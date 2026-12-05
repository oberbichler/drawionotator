//! Performance benchmarks for the agent integration pipeline.
//!
//! Run in release mode for accurate numbers:
//! `cargo test --release --manifest-path src-tauri/Cargo.toml bench:: -- --ignored --nocapture --test-threads=1`

use std::fmt::Write as _;
use std::io::Write as _;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::json;

use crate::bridge::{Bridge, Route};
use crate::diagram;
use crate::events::{RecordingSink, name};
use crate::feedback::{CellRef, FeedbackKind, item};
use crate::mcp;
use crate::session::Session;

struct CountingListener {
    inner: tokio::net::TcpListener,
    accepts: Arc<AtomicUsize>,
}

impl axum::serve::Listener for CountingListener {
    type Io = tokio::net::TcpStream;
    type Addr = std::net::SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            match self.inner.accept().await {
                Ok(conn) => {
                    self.accepts.fetch_add(1, Ordering::Relaxed);
                    return conn;
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(5)).await,
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        self.inner.local_addr()
    }
}

fn percentile(sorted: &[Duration], p: f64) -> Duration {
    if sorted.is_empty() {
        return Duration::ZERO;
    }
    let max_idx = sorted.len() - 1;
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_precision_loss
    )]
    let idx = ((max_idx as f64) * p).round() as usize;
    sorted[idx.min(max_idx)]
}

fn report(label: &str, samples: &mut [Duration], extra: &str) {
    samples.sort_unstable();
    let total: Duration = samples.iter().copied().sum();
    let mean = total / u32::try_from(samples.len().max(1)).unwrap_or(1);
    let p50 = percentile(samples, 0.50);
    let p95 = percentile(samples, 0.95);
    let p99 = percentile(samples, 0.99);
    eprintln!(
        "[BENCH] {label:<42} n={:<4} mean={:>8.3}ms p50={:>8.3}ms p95={:>8.3}ms p99={:>8.3}ms total={:>8.2}ms {extra}",
        samples.len(),
        mean.as_secs_f64() * 1000.0,
        p50.as_secs_f64() * 1000.0,
        p95.as_secs_f64() * 1000.0,
        p99.as_secs_f64() * 1000.0,
        total.as_secs_f64() * 1000.0,
    );
}

fn generate_diagram(cell_count: usize) -> String {
    let mut xml = String::with_capacity(cell_count * 180);
    xml.push_str(
        "<mxfile host=\"drawionotator\">\n  <diagram id=\"p1\" name=\"Architecture\">\n    <mxGraphModel dx=\"2000\" dy=\"2000\">\n      <root>\n        <mxCell id=\"0\" />\n        <mxCell id=\"1\" parent=\"0\" />\n",
    );
    let vertices = cell_count * 2 / 3;
    for i in 0..vertices {
        let x = (i % 25) * 160;
        let y = (i / 25) * 90;
        let _ = writeln!(
            xml,
            "        <mxCell id=\"v{i}\" value=\"Service &lt;b&gt;{i}&lt;/b&gt; (region-eu)\" style=\"rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;\" vertex=\"1\" parent=\"1\"><mxGeometry x=\"{x}\" y=\"{y}\" width=\"140\" height=\"60\" as=\"geometry\" /></mxCell>"
        );
    }
    for i in 0..(cell_count - vertices) {
        let src = i % vertices;
        let dst = (i + 1) % vertices;
        let _ = writeln!(
            xml,
            "        <mxCell id=\"e{i}\" value=\"rpc-{i}\" style=\"edgeStyle=orthogonalEdgeStyle;rounded=1;\" edge=\"1\" parent=\"1\" source=\"v{src}\" target=\"v{dst}\"><mxGeometry relative=\"1\" as=\"geometry\" /></mxCell>"
        );
    }
    xml.push_str("      </root>\n    </mxGraphModel>\n  </diagram>\n</mxfile>\n");
    xml
}

fn compress_diagram(plain_xml: &str) -> String {
    let start = plain_xml.find("<mxGraphModel").unwrap();
    let end = plain_xml.find("</mxGraphModel>").unwrap() + "</mxGraphModel>".len();
    let model = &plain_xml[start..end];
    let encoded: String = model
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect();
    let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
    enc.write_all(encoded.as_bytes()).unwrap();
    let b64 = base64::engine::general_purpose::STANDARD.encode(enc.finish().unwrap());
    format!(
        "<mxfile host=\"drawionotator\">\n  <diagram id=\"p1\" name=\"Architecture\">{b64}</diagram>\n</mxfile>\n"
    )
}

const TASKS_META: &str = r#""_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{"extensions":{"io.modelcontextprotocol/tasks":{}}}}"#;

#[test]
#[ignore = "performance benchmark"]
fn b1_bridge_http_roundtrip() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let listener = rt.block_on(tokio::net::TcpListener::bind("127.0.0.1:0")).unwrap();
    let port = listener.local_addr().unwrap().port();
    let accepts = Arc::new(AtomicUsize::new(0));
    let session = Session::new(port);
    let counting = CountingListener {
        inner: listener,
        accepts: accepts.clone(),
    };
    rt.spawn({
        let session = session.clone();
        async move { axum::serve(counting, crate::http::router(session)).await }
    });

    let dir = tempfile::tempdir().unwrap();
    let path = crate::session::sample_in(&dir, "a.drawio");
    session.open(&path).unwrap();

    let bridge = Bridge::new(port);
    let status_line = format!(
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"viewer_status","arguments":{{"path":{path:?}}}}}}}"#
    );

    // Warmup
    for _ in 0..10 {
        let _ = bridge.forward(&status_line, json!(1));
    }

    let before_accepts = accepts.load(Ordering::Relaxed);
    let mut status_samples = Vec::with_capacity(200);
    for _ in 0..200 {
        let t0 = Instant::now();
        let resp = bridge.forward(&status_line, json!(1));
        status_samples.push(t0.elapsed());
        assert_eq!(resp["result"]["isError"], false);
    }
    let status_accepts = accepts.load(Ordering::Relaxed) - before_accepts;
    report(
        "B1a bridge forward(viewer_status)",
        &mut status_samples,
        &format!("tcp_accepts={status_accepts}"),
    );

    // Create a running task and poll tasks/get 200 times
    let wait_line = format!(
        r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"wait_for_feedback","arguments":{{"path":{path:?}}},{TASKS_META}}}}}"#
    );
    let created = bridge.forward(&wait_line, json!(2));
    let task_id = created["result"]["taskId"].as_str().unwrap().to_owned();
    let get_line = format!(
        r#"{{"jsonrpc":"2.0","id":3,"method":"tasks/get","params":{{"taskId":"{task_id}",{TASKS_META}}}}}"#
    );
    let Route::Task(get_req) = Bridge::route(&get_line) else {
        panic!("expected Route::Task");
    };

    let before_accepts = accepts.load(Ordering::Relaxed);
    let mut poll_samples = Vec::with_capacity(200);
    for _ in 0..200 {
        let t0 = Instant::now();
        let resp = bridge.task_request(&get_line, &get_req);
        poll_samples.push(t0.elapsed());
        assert_eq!(resp["result"]["status"], "working");
    }
    let poll_accepts = accepts.load(Ordering::Relaxed) - before_accepts;
    report(
        "B1b bridge task_request(tasks/get)",
        &mut poll_samples,
        &format!("tcp_accepts={poll_accepts}"),
    );

    session.shutdown(false);
    rt.shutdown_background();
}

#[test]
#[ignore = "performance benchmark"]
fn b2_wait_delivery_and_progress_latency() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let listener = rt.block_on(tokio::net::TcpListener::bind("127.0.0.1:0")).unwrap();
    let port = listener.local_addr().unwrap().port();
    let session = Session::new(port);
    rt.spawn({
        let session = session.clone();
        async move { axum::serve(listener, crate::http::router(session)).await }
    });
    let dir = tempfile::tempdir().unwrap();
    let path = crate::session::sample_in(&dir, "a.drawio");
    session.open(&path).unwrap();
    let doc = session.documents()[0].clone();
    let bridge = Arc::new(Bridge::new(port));

    // B2a: Already queued comments, timeout_seconds = 0
    let mut queued_zero = Vec::with_capacity(5);
    let zero_line = format!(
        r#"{{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{{"name":"wait_for_feedback","arguments":{{"path":{path:?},"timeout_seconds":0}}}}}}"#
    );
    for i in 0..5 {
        doc.submit(vec![item(&format!("q{i}"))]);
        let t0 = Instant::now();
        let resp = bridge.forward(&zero_line, json!(10));
        queued_zero.push(t0.elapsed());
        assert!(resp.to_string().contains(&format!("[q{i}]")));
    }
    report("B2a wait(queued, timeout=0)", &mut queued_zero, "");

    // B2b: Already queued comments, default timeout
    let mut queued_default = Vec::with_capacity(5);
    let default_line = format!(
        r#"{{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{{"name":"wait_for_feedback","arguments":{{"path":{path:?}}}}}}}"#
    );
    for i in 0..5 {
        doc.submit(vec![item(&format!("d{i}"))]);
        let t0 = Instant::now();
        let resp = bridge.forward(&default_line, json!(11));
        queued_default.push(t0.elapsed());
        assert!(resp.to_string().contains(&format!("[d{i}]")));
    }
    report("B2b wait(queued, default timeout)", &mut queued_default, "");

    // B2c: Live push with progressToken (measures keep_alive join latency)
    let mut progress_join = Vec::with_capacity(10);
    for _ in 0..10 {
        let stop = Arc::new(crate::bridge::StopSignal::default());
        let waiter_stop = stop.clone();
        let progress = std::thread::spawn(move || {
            crate::bridge::keep_alive(&json!("tok"), &waiter_stop, Duration::from_secs(15), |_| {});
        });
        // let thread enter wait
        std::thread::sleep(Duration::from_millis(7));
        let t0 = Instant::now();
        stop.stop();
        progress.join().unwrap();
        progress_join.push(t0.elapsed());
    }
    report("B2c keep_alive shutdown join", &mut progress_join, "");

    session.shutdown(false);
    rt.shutdown_background();
}

#[test]
#[ignore = "performance benchmark"]
fn b3_reply_settle_latency() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let session = Session::new(0);
    let dir = tempfile::tempdir().unwrap();
    let path = crate::session::sample_in(&dir, "a.drawio");
    session.open(&path).unwrap();

    // B3a: File modified atomically before reply
    let mut modified_samples = Vec::with_capacity(8);
    for i in 0..8 {
        let updated = diagram::SAMPLE.replace("Postgres", &format!("Postgres-{i}"));
        std::fs::write(&path, updated).unwrap();
        let msg = json!({
            "jsonrpc": "2.0", "id": i, "method": "tools/call",
            "params": { "name": "reply", "arguments": { "path": path, "message": "updated", "changed_cells": ["db"] } }
        });
        let t0 = Instant::now();
        let resp = rt.block_on(mcp::handle(&session, Some("a"), &msg)).unwrap();
        modified_samples.push(t0.elapsed());
        assert!(resp.to_string().contains("The file is valid."));
    }
    report("B3a reply(after atomic edit)", &mut modified_samples, "");

    // B3b: File unchanged before reply
    let mut unchanged_samples = Vec::with_capacity(8);
    for i in 0..8 {
        let msg = json!({
            "jsonrpc": "2.0", "id": 100 + i, "method": "tools/call",
            "params": { "name": "reply", "arguments": { "path": path, "message": "noted" } }
        });
        let t0 = Instant::now();
        let resp = rt.block_on(mcp::handle(&session, Some("a"), &msg)).unwrap();
        unchanged_samples.push(t0.elapsed());
        assert!(resp.to_string().contains("The file is valid."));
    }
    report("B3b reply(unchanged file)", &mut unchanged_samples, "");

    session.shutdown(false);
}

#[test]
#[ignore = "performance benchmark"]
fn b4_large_diagram_operations() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let plain = generate_diagram(1500);
    let compressed = compress_diagram(&plain);
    let dir = tempfile::tempdir().unwrap();
    let plain_path = dir.path().join("large.drawio");
    std::fs::write(&plain_path, &plain).unwrap();
    let plain_str = plain_path.canonicalize().unwrap().display().to_string();

    // B4a: parse + problems (plain 1500 cells)
    let mut parse_samples = Vec::with_capacity(20);
    for _ in 0..20 {
        let t0 = Instant::now();
        let d = diagram::parse(&plain).unwrap();
        let p = d.problems();
        parse_samples.push(t0.elapsed());
        assert_eq!(p, Vec::<String>::new());
    }
    report("B4a parse+problems (1500 plain)", &mut parse_samples, "");

    // B4b: Document::open (plain 1500 cells)
    let mut open_samples = Vec::with_capacity(10);
    for _ in 0..10 {
        let session = Session::new(0);
        let t0 = Instant::now();
        session.open(&plain_str).unwrap();
        open_samples.push(t0.elapsed());
        session.shutdown(false);
    }
    report("B4b Session::open (1500 plain)", &mut open_samples, "");

    // B4c: Document::open (compressed 1500 cells)
    let comp_path = dir.path().join("large_comp.drawio");
    std::fs::write(&comp_path, &compressed).unwrap();
    let comp_str = comp_path.canonicalize().unwrap().display().to_string();
    let mut open_comp_samples = Vec::with_capacity(10);
    for _ in 0..10 {
        let session = Session::new(0);
        let t0 = Instant::now();
        session.open(&comp_str).unwrap();
        open_comp_samples.push(t0.elapsed());
        session.shutdown(false);
    }
    report("B4c Session::open (1500 compressed)", &mut open_comp_samples, "");

    // B4d: Document::save (1500 cells)
    let session = Session::new(0);
    let (doc, _) = session.open(&plain_str).unwrap();
    let mut save_samples = Vec::with_capacity(10);
    for i in 0..10 {
        let (_, base) = doc.snapshot().unwrap();
        let edited = plain.replace(
            "Service &lt;b&gt;0&lt;/b&gt;",
            &format!("Service &lt;b&gt;{i}&lt;/b&gt;"),
        );
        let t0 = Instant::now();
        doc.save(&edited, base, &["v0".into()], false).unwrap();
        save_samples.push(t0.elapsed());
    }
    report("B4d Document::save (1500 plain)", &mut save_samples, "");

    // B4e: Document::submit (20 cell refs -> line lookup)
    let mut submit_samples = Vec::with_capacity(100);
    let cells: Vec<CellRef> = (0..20)
        .map(|i| CellRef {
            id: format!("v{}", i * 45),
            ..CellRef::default()
        })
        .collect();
    for i in 0..100 {
        let mut fb = item(&format!("s{i}"));
        fb.kind = FeedbackKind::Cells;
        fb.page = 1;
        fb.cells = cells.clone();
        let t0 = Instant::now();
        doc.submit(vec![fb]);
        submit_samples.push(t0.elapsed());
        let drained = doc.feedback.drain();
        assert!(drained[0].cells.iter().all(|c| c.line.is_some()));
    }
    report("B4e Document::submit (20 cells/1500)", &mut submit_samples, "");

    // B4f: reply changed_cells check (30 cells in 1500-cell diagram, without settle I/O wait)
    let changed_ids: Vec<String> = (0..30).map(|i| format!("v{}", i * 30)).collect();
    let mut reply_samples = Vec::with_capacity(10);
    for i in 0..10 {
        let msg = json!({
            "jsonrpc": "2.0", "id": i, "method": "tools/call",
            "params": { "name": "reply", "arguments": { "path": plain_str, "message": "ok", "changed_cells": changed_ids } }
        });
        let t0 = Instant::now();
        let resp = rt.block_on(mcp::handle(&session, Some("a"), &msg)).unwrap();
        reply_samples.push(t0.elapsed());
        assert!(resp.to_string().contains("The file is valid."));
    }
    report("B4f reply (30 changed_cells/1500)", &mut reply_samples, "");

    // B4g: uncompress (1500 compressed cells)
    let mut uncomp_samples = Vec::with_capacity(5);
    for _ in 0..5 {
        std::fs::write(&comp_path, &compressed).unwrap();
        let s2 = Session::new(0);
        let (d2, _) = s2.open(&comp_str).unwrap();
        let t0 = Instant::now();
        assert!(d2.uncompress().unwrap());
        uncomp_samples.push(t0.elapsed());
        s2.shutdown(false);
    }
    report("B4g Document::uncompress (1500)", &mut uncomp_samples, "");

    session.shutdown(false);
}

#[test]
#[ignore = "performance benchmark"]
#[allow(clippy::too_many_lines)]
fn b5_events_and_async_responsiveness() {
    // B5a: Count STATUS events per wait_for_feedback cycle
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let session = Session::new(0);
    let sink = Arc::new(RecordingSink::default());
    session.set_sink(sink.clone());
    let dir = tempfile::tempdir().unwrap();
    let path = crate::session::sample_in(&dir, "a.drawio");
    session.open(&path).unwrap();
    let doc = session.documents()[0].clone();

    sink.0.lock().unwrap().clear();
    let wait_task = rt.spawn({
        let session = session.clone();
        let path = path.clone();
        async move {
            let msg = json!({
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": { "name": "wait_for_feedback", "arguments": { "path": path } }
            });
            mcp::handle(&session, Some("a"), &msg).await
        }
    });
    while doc.feedback.listeners() == 0 {
        std::thread::sleep(Duration::from_millis(2));
    }
    doc.submit(vec![item("c1")]);
    rt.block_on(wait_task).unwrap().unwrap();
    let status_events = sink
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|(ev, _)| ev == name::STATUS)
        .count();
    eprintln!("[BENCH] B5a STATUS events per wait cycle          count={status_events}");

    // B5b: Tokio worker responsiveness during concurrent open_diagram(uncompress: true) on 2-worker runtime
    let plain = generate_diagram(1500);
    let compressed = compress_diagram(&plain);
    let heavy_files: Vec<String> = (0..4)
        .map(|i| {
            let p = dir.path().join(format!("heavy_{i}.drawio"));
            std::fs::write(&p, &compressed).unwrap();
            p.canonicalize().unwrap().display().to_string()
        })
        .collect();
    let fake_png = base64::engine::general_purpose::STANDARD.encode(vec![42u8; 512 * 1024]);
    let mut img_item = item("img1");
    img_item.kind = FeedbackKind::Area;
    img_item.image = Some(fake_png.clone());
    img_item.clean = Some(fake_png.clone());
    doc.submit(vec![img_item]);
    rt.block_on(mcp::handle(
        &session,
        Some("img"),
        &json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": { "name": "wait_for_feedback", "arguments": { "path": path, "timeout_seconds": 0 } }
        }),
    ));

    let mut ping_samples = rt.block_on(async {
        let done = Arc::new(AtomicBool::new(false));
        let workers = tokio::spawn({
            let s = session.clone();
            let done = done.clone();
            async move {
                let mut handles = Vec::new();
                for p in heavy_files {
                    let s = s.clone();
                    handles.push(tokio::spawn(async move {
                        let msg = json!({
                            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                            "params": { "name": "open_diagram", "arguments": { "path": p, "uncompress": true } }
                        });
                        mcp::handle(&s, Some("heavy"), &msg).await
                    }));
                }
                for h in handles {
                    let _ = h.await;
                }
                done.store(true, Ordering::SeqCst);
            }
        });
        let mut pings = Vec::new();
        let mut i = 0;
        while !done.load(Ordering::SeqCst) {
            let s = session.clone();
            let t0 = Instant::now();
            let _ = tokio::spawn(async move {
                let msg = json!({ "jsonrpc": "2.0", "id": i, "method": "ping" });
                mcp::handle(&s, None, &msg).await
            })
            .await;
            pings.push(t0.elapsed());
            i += 1;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let _ = workers.await;
        pings
    });
    let max_ping = ping_samples.iter().copied().max().unwrap_or_default();
    report(
        "B5b Tokio ping during 4x uncompress",
        &mut ping_samples,
        &format!("max={:.3}ms", max_ping.as_secs_f64() * 1000.0),
    );

    // B5c: Repeated get_comments with large PNG (measures redundant PNG disk writes)
    let mut get_comment_samples = Vec::with_capacity(20);
    for i in 0..20 {
        let msg = json!({
            "jsonrpc": "2.0", "id": i, "method": "tools/call",
            "params": { "name": "get_comments", "arguments": { "path": path, "ids": ["img1"] } }
        });
        let t0 = Instant::now();
        let resp = rt.block_on(mcp::handle(&session, Some("img"), &msg)).unwrap();
        get_comment_samples.push(t0.elapsed());
        assert_eq!(resp["result"]["isError"], false);
    }
    report("B5c get_comments (2x 512KB PNG)", &mut get_comment_samples, "");

    // B5d: File-watcher burst (20 rapid writes)
    let burst_path = dir.path().join("burst.drawio");
    std::fs::write(&burst_path, diagram::SAMPLE).unwrap();
    let burst_str = burst_path.canonicalize().unwrap().display().to_string();
    let s_burst = Session::new(0);
    let burst_sink = Arc::new(RecordingSink::default());
    s_burst.set_sink(burst_sink.clone());
    let (burst_doc, _) = s_burst.open(&burst_str).unwrap();
    burst_sink.0.lock().unwrap().clear();
    let t_burst = Instant::now();
    for i in 0..20 {
        std::fs::write(
            &burst_path,
            diagram::SAMPLE.replace("Postgres", &format!("PG-{i}")),
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(8));
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    while !burst_doc.xml().is_some_and(|x| x.contains("PG-19")) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    let burst_elapsed = t_burst.elapsed();
    let reloads = burst_sink
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|(ev, _)| ev == name::DIAGRAM_CHANGED)
        .count();
    eprintln!(
        "[BENCH] B5d watcher burst (20 writes)             elapsed={:>8.2}ms reloads={reloads}",
        burst_elapsed.as_secs_f64() * 1000.0
    );
    s_burst.shutdown(false);

    session.shutdown(false);
}

/// Generate a complex diagram with `clusters` containers × `per_cluster` nested shapes + edges.
fn generate_complex_diagram(clusters: usize, per_cluster: usize) -> String {
    let total = clusters * (1 + per_cluster * 2);
    let mut xml = String::with_capacity(total * 200);
    xml.push_str(
        "<mxfile host=\"drawionotator\">\n  <diagram id=\"p1\" name=\"Complex\">\n    <mxGraphModel dx=\"4000\" dy=\"4000\">\n      <root>\n        <mxCell id=\"0\" />\n        <mxCell id=\"1\" parent=\"0\" />\n",
    );
    for c in 0..clusters {
        let cx = (c % 5) * 620 + 20;
        let cy = (c / 5) * 420 + 20;
        let _ = writeln!(
            xml,
            "        <mxCell id=\"cluster-{c}\" value=\"Cluster {c}\" style=\"swimlane;whiteSpace=wrap;html=1;rounded=1;startSize=28;fillColor=#dae8fc;strokeColor=#6c8ebf;\" vertex=\"1\" parent=\"1\"><mxGeometry x=\"{cx}\" y=\"{cy}\" width=\"580\" height=\"380\" as=\"geometry\" /></mxCell>"
        );
        for s in 0..per_cluster {
            let sx = (s % 4) * 135 + 20;
            let sy = (s / 4) * 80 + 40;
            let _ = writeln!(
                xml,
                "        <mxCell id=\"n-{c}-{s}\" value=\"Svc {c}.{s}\" style=\"rounded=1;whiteSpace=wrap;html=1;fillColor=#d5e8d4;strokeColor=#82b366;\" vertex=\"1\" parent=\"cluster-{c}\"><mxGeometry x=\"{sx}\" y=\"{sy}\" width=\"120\" height=\"55\" as=\"geometry\" /></mxCell>"
            );
        }
        for s in 0..per_cluster {
            let next = (s + 1) % per_cluster;
            let _ = writeln!(
                xml,
                "        <mxCell id=\"e-{c}-{s}\" value=\"rpc\" style=\"edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;\" edge=\"1\" parent=\"cluster-{c}\" source=\"n-{c}-{s}\" target=\"n-{c}-{next}\"><mxGeometry relative=\"1\" as=\"geometry\" /></mxCell>"
            );
        }
    }
    xml.push_str("      </root>\n    </mxGraphModel>\n  </diagram>\n</mxfile>\n");
    xml
}

#[test]
#[ignore = "performance benchmark"]
#[allow(clippy::too_many_lines, clippy::cast_precision_loss)]
fn b6_complex_large_diagram_edit_and_inspect() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    // 50 clusters × (1 container + 30 vertices + 30 edges) = 3,050 cells!
    let complex_xml = generate_complex_diagram(50, 30);
    let raw_bytes = complex_xml.len();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("complex_3050.drawio");
    std::fs::write(&path, &complex_xml).unwrap();
    let path_str = path.canonicalize().unwrap().display().to_string();

    let session = Session::new(0);
    let t_open = Instant::now();
    session.open(&path_str).unwrap();
    eprintln!(
        "[BENCH] B6  open 3050-cell complex diagram        elapsed={:>8.3}ms raw_xml={}KB",
        t_open.elapsed().as_secs_f64() * 1000.0,
        raw_bytes / 1024
    );

    // B6a: edit_diagram 12-op batch (relabel, multi-style, move, group, add_vertex, add_edge, align, delete)
    let mut edit_samples = Vec::with_capacity(10);
    for i in 0..10 {
        // Restore clean 3050-cell file for each timed batch
        std::fs::write(&path, &complex_xml).unwrap();
        let msg = json!({
            "jsonrpc": "2.0", "id": i, "method": "tools/call",
            "params": {
                "name": "edit_diagram",
                "arguments": {
                    "path": path_str,
                    "ops": [
                        { "op": "relabel", "id": "n-0-0", "label": format!("Gateway v{i}") },
                        { "op": "style", "ids": ["n-0-1", "n-0-2", "n-0-3", "n-0-4"], "set": { "fillColor": "#fff2cc", "dashed": true } },
                        { "op": "geometry", "ids": ["n-1-0", "n-1-1"], "dx": 15, "dy": 10 },
                        { "op": "group", "id": format!("sub-{i}"), "ids": ["n-2-0", "n-2-1", "n-2-2"], "label": "Subgroup" },
                        { "op": "add_vertex", "id": format!("new-{i}"), "parent": "cluster-0", "label": "Cache", "x": 420, "y": 280, "w": 110, "h": 50 },
                        { "op": "add_edge", "source": "n-0-0", "target": format!("new-{i}"), "label": "cache" },
                        { "op": "align", "ids": ["n-3-0", "n-3-1", "n-3-2"], "axis": "top", "distribute": "horizontal", "gap": 24 },
                        { "op": "delete", "ids": ["cluster-49"] }
                    ],
                    "message": "Updated complex architecture",
                    "resolved_ids": ["c1"]
                }
            }
        });
        let t0 = Instant::now();
        let resp = rt.block_on(mcp::handle(&session, Some("a"), &msg)).unwrap();
        edit_samples.push(t0.elapsed());
        assert_eq!(resp["result"]["isError"], false, "{resp}");
    }
    report("B6a edit_diagram (8 complex ops / 3050)", &mut edit_samples, "");

    // Restore full 3050-cell file and re-open for inspect benchmarks
    std::fs::write(&path, &complex_xml).unwrap();
    session.open(&path_str).unwrap();

    // B6b: inspect_diagram container query on 3050 cells
    let mut inspect_container = Vec::with_capacity(50);
    let mut container_bytes = 0usize;
    for i in 0..50 {
        let msg = json!({
            "jsonrpc": "2.0", "id": 100 + i, "method": "tools/call",
            "params": { "name": "inspect_diagram", "arguments": { "path": path_str, "container": "cluster-5" } }
        });
        let t0 = Instant::now();
        let resp = rt.block_on(mcp::handle(&session, Some("a"), &msg)).unwrap();
        inspect_container.push(t0.elapsed());
        container_bytes = resp["result"]["content"][0]["text"].as_str().unwrap().len();
    }
    report(
        "B6b inspect_diagram(container / 3050)",
        &mut inspect_container,
        &format!(
            "out={}B vs raw={}B ({:.1}x smaller)",
            container_bytes,
            raw_bytes,
            raw_bytes as f64 / container_bytes.max(1) as f64
        ),
    );

    // B6c: inspect_diagram neighborhood `ids` query on 3050 cells
    let mut inspect_ids = Vec::with_capacity(50);
    let mut ids_bytes = 0usize;
    for i in 0..50 {
        let msg = json!({
            "jsonrpc": "2.0", "id": 200 + i, "method": "tools/call",
            "params": { "name": "inspect_diagram", "arguments": { "path": path_str, "ids": ["n-10-5", "cluster-10"] } }
        });
        let t0 = Instant::now();
        let resp = rt.block_on(mcp::handle(&session, Some("a"), &msg)).unwrap();
        inspect_ids.push(t0.elapsed());
        ids_bytes = resp["result"]["content"][0]["text"].as_str().unwrap().len();
    }
    report(
        "B6c inspect_diagram(ids / 3050)",
        &mut inspect_ids,
        &format!(
            "out={}B vs raw={}B ({:.1}x smaller)",
            ids_bytes,
            raw_bytes,
            raw_bytes as f64 / ids_bytes.max(1) as f64
        ),
    );

    // B6d: inspect_diagram area query on 3050 cells
    let mut inspect_area = Vec::with_capacity(50);
    for i in 0..50 {
        let msg = json!({
            "jsonrpc": "2.0", "id": 300 + i, "method": "tools/call",
            "params": { "name": "inspect_diagram", "arguments": { "path": path_str, "area": [0, 0, 700, 500] } }
        });
        let t0 = Instant::now();
        let resp = rt.block_on(mcp::handle(&session, Some("a"), &msg)).unwrap();
        inspect_area.push(t0.elapsed());
        assert_eq!(resp["result"]["isError"], false);
    }
    report("B6d inspect_diagram(area / 3050)", &mut inspect_area, "");

    session.shutdown(false);
}
