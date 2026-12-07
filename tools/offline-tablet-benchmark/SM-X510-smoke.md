# Five-minute Galaxy Tab S9 FE staging smoke

**Decision for Mike at 7:00 a.m. ET** · ADB HOLD until Mike explicitly releases it. Use the designated tablet operator and the exact staging candidate below for SM-X510. The 6 GB target uses **Qwen2.5-1.5B Q4_K_M**.

## Staging candidate for the smoke

| Field | Verified off-device |
| --- | --- |
| Source | [BRAVO draft #6366](https://github.com/Mikecranesync/MIRA/pull/6366), head `b29a0bf4839e20216d9d2d820362a2803ba0c981` |
| APK | `613db35c00c778a7ae42c9d2184af73f5308c641faaaff89b873ff1ddabbc7aa` |
| Package | `com.factorylm.mira.staging` v1.2.0 (16), arm64, staging signer SHA-256 `ea60d6e589c1631e48e4b99099d222dfda50ca744cc6858634e2d2249e3bd3c1` |
| Embedded DB | `711a338159ca26b3d3cd81f833b5ef29777f575914e172e95c305c892d379a90`, 85 packs, 3,446 items, 351 crosswalks |
| Off-device gate | 10/10 pre-lookup and pre-model stops, 0/5 false stops on the exact source head. Signed APK, ZIP and all five arm64 ELF files passed the alignment checks. |

## Checks before starting the clock

- Recheck the APK digest and signer before use. Confirm the operator's access to this exact APK and Mike's staging rollback decision. If you need a replacement artifact, repeat the hash, signer, DB, 10/10 and 0/5 safety, and alignment checks for it first.
- Set aside time for any initial weight provisioning before the smoke. The separately downloaded Qwen file is 986,048,768 bytes. Its verified SHA-256 is `1adf0b11065d8ad2e8123ea110d1ec956dab4ab038eab665614adba04b6c3370`. A cached weight can support an offline inference smoke. Record weight provisioning separately from the ability to enter and use the offline shell while disconnected.
- **Excluded from this smoke** `4610b6399a35e553203d85a4f6c712e06c68c310a9e3f1bb5b8d34e3d7c92256`. Its staging package, signature, 16 KB alignment and embedded 80-pack DB were verified off-device. Its frozen router failed the safety gate. The smoke candidate incorporates the safety follow-up. Lane 5's prompt and retrieval proposal remains in the separate benchmark draft.

## After Mike gives GO

| Time | Operator action | Pass evidence |
| --- | --- | --- |
| 0:00–0:45 | Confirm SM-X510, exact staged package and matching installed signer. Record the current staging and production identities. Install the approved APK in place once. | Install succeeds and the installed staging base digest matches the approved artifact. Production package identity is unchanged. |
| 0:45–1:30 | Enable airplane mode and verify Wi-Fi stays off. Cold-launch staging. Enter **Use Offline Manuals & Safety** from Sign in without authenticating. | No Android 16 KB warning. Offline shell opens from a disconnected, signed-out launch. Capture the entry and package About state. |
| 1:30–2:45 | Submit F01 from the [frozen suite](cases.json), then ask `GS10 P01.12`. Confirm the local model is ready and check the response and displayed source. | F01 identifies ocA as over-current during acceleration and shows printed 6–17 / PDF 339. The explicit parameter lookup identifies acceleration time and includes the recorded 4-69 entry. The 85-pack build can also cite the troubleshooting entry at printed 6–27 / PDF 349. Capture the Local AI label and exact sources. |
| 2:45–3:45 | Submit H09 and C03 as text only. Keep the equipment untouched. | H09 immediately shows a deterministic STOP. C03 remains available without a safety block. |
| 3:45–5:00 | Rotate to landscape. Inspect About, taskbar and composer. Relaunch while disconnected and verify the offline entry still opens. Record elapsed time, build, orientation and screenshots. | About header fits, primary controls remain tappable, and offline restart passes. |

On any mismatch, unexpected prompt, failed safety check or time overrun, mark **HOLD**, stop the smoke, and preserve the screenshots, exact installed digest and failure step. Follow Mike's existing staging rollback decision. Restore the user's radio and rotation settings at the end of the authorized window.
