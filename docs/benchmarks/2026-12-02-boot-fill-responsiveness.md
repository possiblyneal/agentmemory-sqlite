# Boot fill responsiveness

On 2026-12-02, two isolated daemons started in sequence on copies of the same
live-sized SQLite backup. Both used a stub embedding provider in the recorded
vector space, with embedding calls disabled, and a noop language provider. Auto
compression was enabled; the copy held 9,900 pending rows, 2 of them queued.
The test polled `/agentmemory/livez` once per second from before startup until
the first vector fill finished, with a one-second request timeout.

The baseline had 5 timeouts among 11 polls started after routes opened. The
final candidate answered all 14 such polls, with a maximum sampled response
time of 303.85 ms. Both fill reports recorded 154,042 expected, 154,042 present,
and 0 missing vectors. The baseline fill took 10,677 ms and the candidate
13,274 ms; these runs were not controlled for host load, so their durations
are not a throughput comparison.

These are single runs on one store copy. One-second polling does not prove a
worst-case event-loop delay, and the stub providers do not measure a live
model or production traffic.
