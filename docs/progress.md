# Progress of the improvement roadmap

A gate is PASS only when its evidence exists. Work on a later phase went ahead while an earlier gate was open.

| Phase | Status | Date | Gate | Evidence |
| --- | --- | --- | --- | --- |
| 1. Verify and correct claims | done | 2026-12-25 | **PASS**: crash recovery stable at 10 rounds, 3 of 3 runs; unproven claims listed | [crash-recovery-10-rounds.txt](measurements/crash-recovery-10-rounds.txt), [claim-audit.md](claim-audit.md) |
| 2. Real model evaluation | code ready | 2026-12-25 | **NOT TESTED**: needs the owner's yes to a paid run, and a key | [cost and command](evaluation/README.md), [fake run only](measurements/ai-eval-fake.json) |
| 3. Semantic retrieval | code ready | 2026-12-25 | **NOT TESTED**: needs 30 questions written by the owner, then 5 failures read by the owner | [pilot of 16, not the gate](measurements/retrieval-pilot.json) |
| 4. Public deployment | skipped by the owner | 2026-12-25 | **NOT TESTED**: the owner decided against a public demo for now; the HTTPS setup ran locally only | [deployment.md](deployment.md), [local HTTPS run](measurements/https-stack-two-browsers.txt) |
| 5. Alerts and dashboard | done, local receiver | 2026-12-25 | **PASS** for a received alert with time and rule; the outside destination is not chosen | [alert-delivery.txt](measurements/alert-delivery.txt), [dashboard](screenshots/grafana-dashboard.png) |
| 6. Account deletion and export | done | 2026-12-25 | **PASS** | `LifecycleTest`, [data-lifecycle.md](data-lifecycle.md), [checks](measurements/checks-2026-12-25.txt) |
| 7. README and interview defence | done, no live URL | 2026-12-25 | **PASS**: fresh clone runs in 3 commands | [fresh-clone.txt](measurements/fresh-clone.txt), [interview-defense.md](interview-defense.md) |
