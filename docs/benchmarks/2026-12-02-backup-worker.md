# Backup worker responsiveness

On 2026-12-02 an isolated daemon built from the worker change backed up a
copy of a live-sized SQLite backup through `POST /agentmemory/backup`. Its
provider was disabled. The snapshot was 916,148,224 bytes and the worker
reported 16,840 ms. All 17 once-per-second `/agentmemory/livez` polls returned
200; the maximum sampled response time was 13.48 ms.

An independent integrity check on the copy returned `ok`. Its 326,238 KV
rows and 154,042 vector rows matched the source counts taken before the
backup. The daemon was stopped after the run. This is one run, and polling
once per second does not prove a worst-case event-loop delay. The check used
the REST route, which shares the worker with the scheduled sweep; it did not
wait for the scheduled timer or exercise retention.
