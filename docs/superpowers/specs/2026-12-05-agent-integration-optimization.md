# Plan: Optimierung von Stabilität und Performance der Agenten-Integration

## Ziel & Prinzipien

Systematische, **messgetriebene** Optimierung der kompletten Agenten-Integrationskette (`bridge.rs` ↔ `http.rs` ↔ `mcp/*` ↔ `session.rs` ↔ `document.rs` ↔ `feedback.rs` ↔ `diagram.rs` ↔ `lib.rs`).

- **Keine neuen Runtime-Dependencies** in `Cargo.toml`.
- **Volle MCP-Protokollkompatibilität** (`2024-11-05` … `2026-07-28`, Tasks-Extension, Tool-Schemas).
- **Evidenzbasiertes Behalten/Verwerfen:**
  - Stabilitäts-Maßnahmen (S1–S9) müssen jeweils einen deterministischen Stresstest/Regressionstest von FAIL → PASS drehen.
  - Performance-Maßnahmen (P1–P8) werden im `--release`-Profil gegen eine Baseline gemessen und **nur behalten**, wenn sie eine Zielmetrik messbar verbessern (≥ 15 % Latenz-/CPU-Reduktion, messbar weniger Verbindungen/Threads/Events oder Eliminierung von Tokio-Worker-Blocking).

---

## Phase 1: Mess- & Stresstest-Harness (Baseline)

### Performance-Benchmarks (`#[ignore]`, ausgeführt via `cargo test --release -- --ignored --nocapture`)
- **B1 — Bridge ↔ HTTP Roundtrip:** 300× `viewer_status` + 300× `tasks/get`-Polling — p50/p95/p99-Latenz, Gesamtdauer, Anzahl geöffneter TCP-Verbindungen am Server.
- **B2 — `wait_for_feedback`-Delivery & `progressToken`-Shutdown:**
  - B2a: Bereits gequeute Kommentare abholen (`timeout_seconds: 0` und normal).
  - B2b: Live-Push `doc.submit()` → JSON-RPC-Antwort über Bridge mit `progressToken` (`keep_alive`-Join-Overhead).
- **B3 — `reply` + `settle` Roundtrip:** Latenz nach Datei-Edit (valide atomare Änderung & unveränderte Datei).
- **B4 — Große Diagramme (1.500 Cells, plain & komprimiert):** `open`, `save`, `submit` (Line-Lookup), `reply` (`changed_cells`-Prüfung), `parse` + `problems`.
- **B5 — Burst & Async-Responsiveness:**
  - B5a: 20 schnelle Dateischreibvorgänge (gespawnte OS-Threads / Reload-Dauer).
  - B5b: Anzahl emittierter `STATUS`-Events pro `wait_for_feedback`-Zyklus.
  - B5c: Tokio-Worker-Responsiveness (`/mcp` `ping`-Latenz während parallelem `uncompress` / `save_png` auf limitiertem 2-Worker-Runtime).

### Stabilitäts-Stresstests (regulärer Bestandteil von `cargo test`)
- **S1:** Bridge-EOF-Cleanup — `shutdown()` cancelt offene `running`-Calls und aktive `tasks` im Viewer (`listeners == 0`).
- **S2:** HTTP-Timeout-Enforcement — hängender Server blockiert `tasks/get`, `viewer_status`, `notify_viewer` nicht unbegrenzt.
- **S3:** `FeedbackQueue::wait` Races — Superseded Waiter darf bei gleichzeitigem Timeout nichts drainen; Close/Supersede bricht `BATCH_GRACE` sofort ab.
- **S4:** `resolve_or_reopen` mit `file://`-URLs und `~`-Pfaden nach Neustart.
- **S5:** Parallele Agenten & Task-Cleanup — 10 gleichzeitige Clients, abgeholte Tasks beenden Hintergrund-Sleeper sofort, abgelaufene Bridge-Tasks werden bereinigt.
- **S6:** Graceful HTTP Shutdown — `Session::shutdown` liefert `closed_note`/`quit_note` vollständig an wartende HTTP-Clients aus, bevor der Server stoppt.
- **S7:** Cross-Process Launch-Lock — zwei `Bridge`-Instanzen serialisieren den Viewer-Start über Lock-Datei.

---

## Phase 2: Stabilitäts-Maßnahmen (S1–S9)

| ID | Modul | Maßnahme |
|----|-------|----------|
| **S1** | `bridge.rs` | Bei `stdin`-EOF alle laufenden Requests (`notifications/cancelled`) und offenen MCP-Tasks (`tasks/cancel`) mit kurzem Timeout abbrechen. |
| **S2** | `bridge.rs` | Getrennte `ureq::Agent`-Timeouts: schneller Agent (Connect 1 s, Global 15 s) für `tasks/*`, `viewer_status`, `open_diagram`, `reply`, `get_comments`; kurzer Agent (2 s) für `notify_viewer`; langer Agent (Connect 2 s, kein Global-Timeout) nur für blockierendes `wait_for_feedback`. |
| **S3** | `feedback.rs` | Timeout-Zweig prüft `!current()` vor `drain()`; während `BATCH_GRACE` auf `changes.changed()` reagieren (sofortiger Ausstieg bei `Closed`/`Superseded`). |
| **S4** | `mcp/tools.rs` | `resolve_or_reopen` normalisiert Pfade (`paths::normalize`) vor `.is_file()`, damit `file://` und `~` funktionieren. |
| **S5** | `mcp/mod.rs`, `mcp/tasks.rs`, `bridge.rs` | `tasks.complete()` signalisiert Abholung/Cancel per `Notify` → kein 60 s-Leerlauf-Task nach Abholung; Bridge bereinigt abgelaufene Einträge in `Bridge::tasks`. |
| **S6** | `lib.rs`, `http.rs` | `axum::serve(...).with_graceful_shutdown(...)` mit kurzem Drain-Fenster nach `session.shutdown(by_user)`. |
| **S7** | `bridge.rs`, `paths.rs` | Prozessübergreifende Launch-Lock-Datei (`create_new` + Stale-Check) gegen parallelen Doppelstart des Viewers. |
| **S8** | `session.rs` | Begrenzung/Aufräumen von `agents` (Cap) und `early_cancels` gegen unbegrenztes Speicherwachstum. |
| **S9** | `bridge.rs` | Konsistentes `begin`/`finish` + Vermeidung von Lock-Poisoning-Abstürzen in Hot-Paths wo sinnvoll. |

---

## Phase 3: Performance-Maßnahmen (P1–P8, A/B-geprüft)

| ID | Modul | Maßnahme | Erwarteter Effekt |
|----|-------|----------|-------------------|
| **P1** | `bridge.rs` | Direct HTTP Post (HTTP/1.1 Keep-Alive Pool) statt vorab `alive()` TCP-Probe + einmaliges JSON-Parsing pro Request | Halbierte TCP-Handshakes, deutlich niedrigere Roundtrip-Latenz & weniger Server-Accepts |
| **P2** | `bridge.rs` | `Condvar`-basiertes `keep_alive` statt 50 ms-Polling-Sleep | Eliminierung von 0–50 ms Tail-Latenz beim `progress.join()` und 0 CPU-Wakeups im Idle |
| **P3** | `document.rs`, `mcp/tools.rs` | Smart `settle()`: sofortiges `sync_from_disk()`; 150 ms Grace-Retry nur wenn Datei ungültig/leer oder im Umbruch | ~150 ms Einsparung bei jedem validen `reply` |
| **P4** | `feedback.rs` | Kein `BATCH_GRACE`-Sleep, wenn Kommentare beim Eintritt in `wait()` bereits vorliegen oder `timeout == 0` | ~300 ms Einsparung bei gequeuten Kommentaren und `timeout_seconds: 0` |
| **P5** | `mcp/tools.rs`, `mcp/text.rs`, `document.rs` | Blocking I/O (`uncompress`, `sync_from_disk`, `save_png`, `resolve`) auf `spawn_blocking` auslagern; `save_png` überspringt bereits geschriebene Dateien | Keine Tokio-Worker-Stalls mehr unter Last, kein redundantes PNG-Schreiben bei `get_comments` |
| **P6** | `diagram.rs`, `document.rs`, `mcp/tools.rs`, `mcp/tasks.rs` | `Arc<Diagram>` statt Full-Clone, Cell-Index (`HashMap`) für O(1)-Lookup, Single-Parse bei `open`/`save`/`uncompress`, Single-HashSet in `problems()`, `Arc<Value>` / gedrosseltes Sweep in `Tasks` | Faktor 2–10× schneller auf großen Diagrammen, deutlich weniger Allokationen |
| **P7** | `document.rs` | Ein wiederverwendeter Debounce-Worker pro `Document` statt `std::thread::spawn` pro `notify`-Event | Konstante Thread-Zahl (1 statt N) bei Schreib-Bursts, sauberes Ende bei `close()` |
| **P8** | `document.rs` | Redundante `self.changed()`-Aufrufe in `wait_for_feedback_as` entfernen | `STATUS`-Events pro Zyklus von 3× auf 1× bei Abschluss reduzieren |

---

## Ergebnisse (Gemessen in `--release`, Baseline vs. Optimiert)

### Performance-Benchmarks (Vorher / Nachher)

| Benchmark | Baseline | Optimiert | Verbesserung | Maßnahme(n) |
|---|---:|---:|---:|---|
| **B1a** `bridge forward(viewer_status)` (n=200) | 0.211 ms · **200** TCP-Accepts | 0.156 ms · **0** TCP-Accepts | **-26 %** (Keep-Alive, 0 neue Sockets) | P1 |
| **B1b** `bridge task_request(tasks/get)` (n=200) | 0.137 ms · **200** TCP-Accepts | 0.119 ms · **0** TCP-Accepts | **-13 %** (Keep-Alive, 0 neue Sockets) | P1, P6 |
| **B2a** `wait(queued, timeout=0)` | 302.620 ms | 0.199 ms | **1.520× schneller (-99.93 %)** | P4 |
| **B2b** `wait(queued, default timeout)` | 302.421 ms | 0.097 ms | **3.118× schneller (-99.97 %)** | P4 |
| **B2c** `keep_alive` Shutdown-Join | 44.265 ms | 0.051 ms | **868× schneller (-99.88 %)** | P2 |
| **B3a** `reply(after atomic edit)` | 152.128 ms | 0.080 ms | **1.902× schneller (-99.95 %)** | P3 |
| **B3b** `reply(unchanged file)` | 152.025 ms | 0.054 ms | **2.815× schneller (-99.96 %)** | P3 |
| **B4a** `parse+problems` (1.500 Cells plain) | 96.817 ms | 2.694 ms | **35.9× schneller (-97.2 %)** | P6, P9 |
| **B4b** `Session::open` (1.500 Cells plain) | 195.917 ms | 4.746 ms | **41.3× schneller (-97.6 %)** | P6, P9 |
| **B4c** `Session::open` (1.500 Cells compressed) | 198.498 ms | 5.977 ms | **33.2× schneller (-97.0 %)** | P6, P9 |
| **B4d** `Document::save` (1.500 Cells plain) | 183.344 ms | 3.247 ms | **56.5× schneller (-98.2 %)** | P6, P9 |
| **B4e** `Document::submit` (20 Cells / 1.500) | 0.202 ms | 0.002 ms | **101× schneller (-99.0 %)** | P6 |
| **B4f** `reply` (30 `changed_cells` / 1.500) | 152.269 ms | 0.097 ms | **1.570× schneller (-99.94 %)** | P3, P6 |
| **B4g** `Document::uncompress` (1.500 Cells) | 106.688 ms | 5.894 ms | **18.1× schneller (-94.5 %)** | P6, P9 |
| **B5a** `STATUS`-Events pro Wait-Zyklus | 5 Events (inkl. inkonsistentem Snapshot) | 3 Events (100 % konsistent) | **-40 % Events (-67 % am Zyklusende)** | P8 |
| **B5b** `4× open_diagram(uncompress)` + Tokio `ping` | ~680 ms Laufzeit (136 Ticks, max 0.085 ms) | ~30 ms Laufzeit (6 Ticks, max 0.033 ms) | **~22× schneller, 0 Worker-Blocking** | P5, P6 |
| **B5c** `get_comments` (2× 512 KB PNG) | 1.479 ms | 0.199 ms | **7.4× schneller (-86.5 %)** | P5 |
| **B5d** Watcher-Burst (20 Schreibvorgänge) | ~20–40 gespawnte OS-Threads | **1** wiederverwendeter Worker-Thread | Konstante Ressourcen, sauberes `close()` | P7 |
| **Gesamtlaufzeit Benchmark-Suite** | **18.75 s** | **1.24 s** | **15.1× schneller** | Alle |

### Bewusst verworfene Kandidaten (kein ausreichender Nutzen / Risiko)

- **Custom Thread-Pool in `bridge.rs` für `tasks/get`:** Bei 1 Hz Polling spart ein eigener Pool nur ~0.03 ms/s (~0.003 % CPU) bei ~80 Zeilen zusätzlicher Komplexität → **verworfen**.
- **`Arc<Value>` für `Tasks::State::Completed`:** `tasks/get` liest das finale Ergebnis genau einmal (danach stoppt das Polling); `State::Working` hält kein `Value` → **0 % Messgewinn → verworfen**.
- **`mtime`-Shortcut in `Document::save()`:** Spart <0.1 ms, riskiert aber verpasste Konflikte bei gleich großen Edits innerhalb derselben Dateisystem-Timestamp-Granularität → **aus Korrektheitsgründen verworfen**.

### Stabilitäts-Verifikation

Alle 10 neuen Stabilitäts- und Stresstests laufen dauerhaft in `cargo test`:
- **S1:** `bridge::tests::shutdown_cancels_running_calls_and_tasks_in_viewer`
- **S2:** `bridge::tests::fast_calls_and_notifications_time_out_on_hanging_server`
- **S3:** `feedback::tests::supersede_and_close_break_batch_grace_immediately`
- **S4:** `mcp::tools::tests::restarted_viewer_reopens_file_url`
- **S5:** `mcp::tasks::tests::fetching_completed_task_signals_settled_immediately`
- **S6:** `bridge::tests::graceful_shutdown_flushes_closed_note_to_waiting_bridge`
- **S7:** `bridge::tests::concurrent_launches_only_spawn_viewer_once`
- **S8:** `session::tests::agent_names_are_bounded`
- **P7:** `document::tests::reload_burst_coalesces_on_single_worker`
- **Stress:** `mcp::tests::concurrent_multi_agent_stress_preserves_all_comments`
