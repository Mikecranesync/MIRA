# Fable Motion DX4 rehearsal manual

Fixture page 5. Fable Motion, DX4, and the fault identifiers are fictional. The table
models common drive faults for an offline exercise.

| Code | Label | Severity | Description | Likely cause | Recommended action |
| --- | --- | --- | --- | --- | --- |
| DX-A1 | Output overcurrent | trip | Drive reports an output-current protection trip. | Output overcurrent | Compare the stored trip and run-status history. |
| DX-B2 | Drive overtemperature | trip | Drive reports a thermal protection trip. | Drive overtemperature | Check the recorded temperature and trip history. |
| DX-C3 | DC bus undervoltage | trip | Drive reports a low DC-bus protection trip. | DC bus undervoltage | Compare timestamps with the recorded supply-event history. |
| DX-D4 | Motor thermal overload | trip | The motor thermal protection model reported a trip. | Motor thermal overload | Review the recorded load and operating history. |
| DX-E5 | Fieldbus communication timeout | trip | Drive reports loss of its fieldbus connection. | Fieldbus communication timeout | Compare the connection-status and trip histories. |
