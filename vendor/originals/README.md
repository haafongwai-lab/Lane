# Original plugin archives

These are the **unmodified npm tarballs** the vendored plugins were copied
from. They are kept only as provenance evidence (what was published, under
which license, at which version); Lane does not use them at build or run time,
and `build.files` excludes this directory from the packaged app.

## `mediapipe-tasks-vision-1.2.3.tgz`

- Package: `@mediapipe/tasks-vision`
- Downloaded from: `https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-1.2.3.tgz`
- Size: 8,798,983 bytes
- npm integrity:
  `sha512-sxJyfhbN+EamexhaaCmUlw7v8vWWMum7VDsORe6d4c8Dk/xlI4qiIgoSw9cE9hpvYhVRRVLIA8y605FbqWkNeQ==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: Apache-2.0 (canonical text copied to `../mediapipe/LICENSE`)
- Not a chat plugin: this is the vision runtime the 摄像头 page runs. Lane
  copies its ES-module bundle and WASM backend, plus two `.tflite` models
  fetched from Google's model storage; the per-file hashes and model URLs are
  in `../mediapipe/NOTICE.md`.

## `opencode-workbuddy-auth-0.2.64.tgz`

- Package: `@magpie-community/opencode-workbuddy-auth@0.2.64`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-workbuddy-auth/-/opencode-workbuddy-auth-0.2.64.tgz`
- Size: 133,439 bytes
- npm integrity:
  `sha512-LlHfWn+z0xphwEIo5sXHOt4mDCfXtDSdUczKvkBsk1NyoIpABPM3D/nfF1LRhO+BG0DaLgIcansROL9bGdC6yQ==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../workbuddy-auth/LICENSE`)
- The copy Lane ships: 0.2.53–0.2.64's state file, offline-model 11166
  handling, the ledger index rewrite, the sign-in proxy diagnosis, the renewal
  log and the cross-host renewal lock, plus Lane's own `modelTiers` → `tier`
  patch (see `../workbuddy-auth/NOTICE.md`).

## `opencode-trae-auth-0.2.65.tgz`

- Package: `@magpie-community/opencode-trae-auth@0.2.65`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-trae-auth/-/opencode-trae-auth-0.2.65.tgz`
- Size: 114,763 bytes
- npm integrity:
  `sha512-SHhxv78JkU8yQAGMv8qkMwljqbGAlQsKAQGFzC7jCLqyWb1Do6SZilP2VS3J0bD/49pqCliX+Kk8YwIlc1NY0Q==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../trae-auth/LICENSE`)
- The copy Lane ships: 0.2.65's token-metered enterprise seat pool, plus Lane's
  own `needsSubscription` patch (see `../trae-auth/NOTICE.md`).

## `opencode-qoder-auth-0.2.94.tgz`

- Package: `@magpie-community/opencode-qoder-auth@0.2.94`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-qoder-auth/-/opencode-qoder-auth-0.2.94.tgz`
- Size: 103,656 bytes
- npm integrity:
  `sha512-djUUmTqNHVRJ12+QIKtoIVpdapL67LRv7AJ+x+tvd5t5aCtEMgsHy2xiGnCkzftU77n50+hSAaw/ZHimSGosFw==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (`LICENSE-CLIProxyAPI` copied to `../qoder-auth/LICENSE`)
- The copy Lane ships: 0.2.90–0.2.94's free-plan check-in answer, dedicated
  credit packages, the cross-host renewal lock, the `1.1.102-hotfix.6` client
  build and `Cosy-MachineCode`, unmodified.

## `opencode-kiro-auth-0.1.55.tgz`

- Package: `@magpie-community/opencode-kiro-auth@0.1.55`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-kiro-auth/-/opencode-kiro-auth-0.1.55.tgz`
- Size: 81,705 bytes
- npm integrity:
  `sha512-1MLthOoyLPUFLj14TUMkdvWKctRoxWAo8NhRmpq4Wz24D9vklgFnSrib3QKd0xyR3zSZnMnK8e9g0vMn52vbPg==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT, as `package.json` declares. The tarball carries no LICENSE file
  of its own; `../kiro-auth/NOTICE.md` records that statement rather than
  inventing a text.
- The copy Lane ships is this tarball's five files unchanged (no Lane patch).

## `opencode-workbuddy-auth-0.2.52.tgz`

- Package: `@magpie-community/opencode-workbuddy-auth@0.2.52`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-workbuddy-auth/-/opencode-workbuddy-auth-0.2.52.tgz`
- Size: 123,674 bytes
- npm integrity:
  `sha512-MjfrDjs1OXIt8KmxlmmdzlxB06kuPRc4/vao89AiYgoMra8ooT0VXmsuJxAE+Cp072LL6nZo3YVXFIgQXXCvDg==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../workbuddy-auth/LICENSE`)
- Superseded by `opencode-workbuddy-auth-0.2.64.tgz`. The copy Lane shipped
  from it was 0.2.50's opt-in `CN_ESTIMATE` window, 0.2.51's model naming fix
  and 0.2.52's renewal save retry, plus Lane's own `modelTiers` → `tier` patch
  (see `../workbuddy-auth/NOTICE.md`).

## `opencode-trae-auth-0.2.64.tgz`

- Package: `@magpie-community/opencode-trae-auth@0.2.64`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-trae-auth/-/opencode-trae-auth-0.2.64.tgz`
- Size: 113,621 bytes
- npm integrity:
  `sha512-/v7OUUAz4DMMxEd25sRf+SeDrqakyWh8AJfZXTGOegqCRmJHnKyM3KpSWFxwmJxHDc34/ldcsyJrTpUHzZqmVg==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../trae-auth/LICENSE`)
- Superseded by `opencode-trae-auth-0.2.65.tgz`. The copy Lane shipped from it
  was 0.2.62's renewal save retry, 0.2.63's IDE model lists and 0.2.64's
  failed-read marker, plus Lane's own `needsSubscription` patch (see
  `../trae-auth/NOTICE.md`).

## `opencode-qoder-auth-0.2.89.tgz`

- Package: `@magpie-community/opencode-qoder-auth@0.2.89`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-qoder-auth/-/opencode-qoder-auth-0.2.89.tgz`
- Size: 101,055 bytes
- npm integrity:
  `sha512-WtcGadddZDTbSq9u4Ifyz3FPnS8W0Uk7d/AvaLiPO1i+yLANgriQTvKDqipUjKN6sZ7YaGy2FrDbv4/Dd9jgaQ==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (`LICENSE-CLIProxyAPI` copied to `../qoder-auth/LICENSE`)
- Superseded by `opencode-qoder-auth-0.2.94.tgz`. The copy Lane shipped from it
  was 0.2.85's wallet batch expiry, 0.2.86's structured output, 0.2.87's
  renewal save retry, 0.2.88's free-plan check-in answer and 0.2.89's plan
  label, unmodified.

## `opencode-kiro-auth-0.1.51.tgz`

- Package: `@magpie-community/opencode-kiro-auth@0.1.51`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-kiro-auth/-/opencode-kiro-auth-0.1.51.tgz`
- Size: 79,019 bytes
- npm integrity:
  `sha512-wWeqkz798Jj0sGTanCLPxmrDeytu3Rf1G9U3Is1FZ0Ief85oAJj0SUFnbsHx7/1jvNy2PBjTAm9TUImVRbmCSQ==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT, as `package.json` declares. The tarball carries no LICENSE file
  of its own; `../kiro-auth/NOTICE.md` records that statement rather than
  inventing a text.
- Superseded by `opencode-kiro-auth-0.1.55.tgz`. The copy Lane shipped from it
  was this tarball's five files unchanged (no Lane patch).

## `opencode-workbuddy-auth-0.2.49.tgz`

- Package: `@magpie-community/opencode-workbuddy-auth@0.2.49`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-workbuddy-auth/-/opencode-workbuddy-auth-0.2.49.tgz`
- Size: 119,707 bytes
- npm integrity:
  `sha512-7LaJ2ONJMgtjlW7dsJ+UTzLvMuOXNxPD9IrP3g5nCSVzRGFG2q7Tjyy+FX1hWirNpyqw4uDD5ADS8AFN2KVzFg==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../workbuddy-auth/LICENSE`)
- Superseded by `opencode-workbuddy-auth-0.2.52.tgz`. The copy Lane shipped
  from it was 0.2.48's `outlasts` window split and 0.2.49's `refusedOnly`
  China windows (the estimate card is gone), plus Lane's own `modelTiers` →
  `tier` patch (see `../workbuddy-auth/NOTICE.md`).

## `opencode-trae-auth-0.2.61.tgz`

- Package: `@magpie-community/opencode-trae-auth@0.2.61`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-trae-auth/-/opencode-trae-auth-0.2.61.tgz`
- Size: 111,053 bytes
- npm integrity:
  `sha512-ZJoUY6dwCBDyP2O+XprxLvV0Cdr9MXwp8467/6lSjZryK9OrJPlOrHB7j6MVUR8tt5XsZj9+XbRInssSlOx1Sw==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../trae-auth/LICENSE`)
- Superseded by `opencode-trae-auth-0.2.64.tgz`. The copy Lane shipped from it
  was 0.2.61's per-account plan read (`site.plans`, `identityOf`, `onPlan`)
  that trims Trae CN's list to the models the account's plan has, plus Lane's
  own `needsSubscription` patch (see `../trae-auth/NOTICE.md`).

## `opencode-qoder-auth-0.2.84.tgz`

- Package: `@magpie-community/opencode-qoder-auth@0.2.84`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-qoder-auth/-/opencode-qoder-auth-0.2.84.tgz`
- Size: 95,864 bytes
- npm integrity:
  `sha512-wmR+fgHGUlf0AXqdstXh5GjnG+acFEiOXfcM45o8yyI31a8Pe3qyLc/ABCr135+HfqkWbtvKok/qhMCNVgjJpg==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (`LICENSE-CLIProxyAPI` copied to `../qoder-auth/LICENSE`)
- Superseded by `opencode-qoder-auth-0.2.89.tgz`. The copy Lane shipped from
  it was 0.2.82–0.2.84's content-refusal mapping (code 406 / HTTP 406 →
  `content_filter`, kept through the queued and mid-stream error paths),
  unmodified.

## `opencode-kiro-auth-0.1.49.tgz`

- Package: `@magpie-community/opencode-kiro-auth@0.1.49`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-kiro-auth/-/opencode-kiro-auth-0.1.49.tgz`
- Size: 77,561 bytes
- npm integrity:
  `sha512-xOVcX2W9eft5CRb6DTKRo2W0BhruAu1M4XCoSFFhDHaPdc/ZkNb9Q9MfiFOoZjY091+onL1VUH+9kTHRNOfjzw==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT, as `package.json` declares. The tarball carries no LICENSE file
  of its own; `../kiro-auth/NOTICE.md` records that statement rather than
  inventing a text.
- Superseded by `opencode-kiro-auth-0.1.51.tgz`. The copy Lane shipped from it
  was this tarball's five files unchanged (no Lane patch).

## `opencode-workbuddy-auth-0.2.47.tgz`

- Package: `@magpie-community/opencode-workbuddy-auth@0.2.47`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-workbuddy-auth/-/opencode-workbuddy-auth-0.2.47.tgz`
- Size: 118,502 bytes
- npm integrity:
  `sha512-AHFZeB/IA9qA9lPJmDHOS2T3Z1DRDJ9joUYRSb2+JniLitxZwo+MVzWDERZFO819jhgBnVq4oI2FZcZ62Xfigw==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../workbuddy-auth/LICENSE`)
- Superseded by `opencode-workbuddy-auth-0.2.49.tgz`. The copy Lane shipped from
  it was 0.2.43–0.2.47's speech/transcription models, the reasoning-signature
  round trip, the Messages-route hint and the fuller error envelope, plus
  Lane's own `modelTiers` → `tier` patch (see `../workbuddy-auth/NOTICE.md`).

## `opencode-trae-auth-0.2.60.tgz`

- Package: `@magpie-community/opencode-trae-auth@0.2.60`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-trae-auth/-/opencode-trae-auth-0.2.60.tgz`
- Size: 108,123 bytes
- npm integrity:
  `sha512-hMrQmuWEBzFEQW+wTlEZcUnBf9mugVXSKFqEe2TxM01303MjxgUkEWJexIEjxHa36zRAr5yJReDKJvpuTgtIlw==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../trae-auth/LICENSE`)
- Superseded by `opencode-trae-auth-0.2.61.tgz`. The copy Lane shipped from it
  was 0.2.58–0.2.60's per-turn settlement read (the `api5-normal.mchost.guru`
  billing host and `/api/v1/commercial/get_session_usage`) and enterprise twin
  ids, plus Lane's own `needsSubscription` patch (see
  `../trae-auth/NOTICE.md`).

## `opencode-qoder-auth-0.2.81.tgz`

- Package: `@magpie-community/opencode-qoder-auth@0.2.81`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-qoder-auth/-/opencode-qoder-auth-0.2.81.tgz`
- Size: 95,047 bytes
- npm integrity:
  `sha512-GoUTrZSnncrpcwTs24q8xH+uK+FIWpGyOse3yofyRt8+ogKqB8sCoUSPrLDUTBKrL9RAFewW9j3I9oj9UDxSHw==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (`LICENSE-CLIProxyAPI` copied to `../qoder-auth/LICENSE`)
- Superseded by `opencode-qoder-auth-0.2.84.tgz`. The copy Lane shipped from it
  was 0.2.75–0.2.81's Qoder Teams site, the `1.1.96-hotfix.8` client build and
  the two prompt fixes, unmodified.

## `opencode-trae-auth-0.2.57.tgz`

- Package: `@magpie-community/opencode-trae-auth@0.2.57`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-trae-auth/-/opencode-trae-auth-0.2.57.tgz`
- Size: 101,912 bytes
- npm integrity:
  `sha512-lghCZ9pB9ebRqG3BfeE2mpdu8eE5PxAUkvzulW3qQ5qfUiBY6uy+OkZ+AJ7Voj2ExY6FZT22yufBdeFUXTGDNA==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../trae-auth/LICENSE`)
- Superseded by `opencode-trae-auth-0.2.60.tgz`. The copy Lane shipped from it
  was 0.2.45–0.2.57's enterprise-seat work (console sign-in, the model's own
  `base_url` endpoint, `TRAE_CUT` continuation), plus Lane's own
  `needsSubscription` patch (see `../trae-auth/NOTICE.md`).

## `opencode-workbuddy-auth-0.2.42.tgz`

- Package: `@magpie-community/opencode-workbuddy-auth@0.2.42`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-workbuddy-auth/-/opencode-workbuddy-auth-0.2.42.tgz`
- Size: 106,772 bytes
- npm integrity:
  `sha512-rYXch1po2LnSdEJw+/TiS6MRr3IDI3qF/YRt64X0NDcmWFn3b9AOdo2YTjvz5Cz16QseEk5GzMCEGwb3TQxafw==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../workbuddy-auth/LICENSE`)
- Superseded by `opencode-workbuddy-auth-0.2.47.tgz`. The copy Lane shipped from
  it was 0.2.39–0.2.42's ahead-renewal (`ahead`), coalesced stream deltas and
  the free window's AI rule, plus Lane's own `modelTiers` → `tier` patch (see
  `../workbuddy-auth/NOTICE.md`).

## `opencode-qoder-auth-0.2.74.tgz`

- Package: `@magpie-community/opencode-qoder-auth@0.2.74`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-qoder-auth/-/opencode-qoder-auth-0.2.74.tgz`
- Size: 90,343 bytes
- npm integrity:
  `sha512-wP7PcUIkQA9W2V8RHrlf2PI7DXjerBhUp4/3KQh60RwRLa5+mOgbYnC0FkhF7E9CH/vaKPuj2dTae5eLEM+0Gg==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (`LICENSE-CLIProxyAPI` copied to `../qoder-auth/LICENSE`)
- Superseded by `opencode-qoder-auth-0.2.81.tgz`. The copy Lane shipped from it
  was 0.2.74's queue-lease fix (`/algo/api/v2/service/ask/finish`),
  unmodified.

## `opencode-workbuddy-auth-0.2.38.tgz`

- Package: `@magpie-community/opencode-workbuddy-auth@0.2.38`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-workbuddy-auth/-/opencode-workbuddy-auth-0.2.38.tgz`
- Size: 102,410 bytes
- npm integrity:
  `sha512-Es0VW9/zkgY+C56eHI+JClKTFJr87kLnBh7CN8teA4Z3oH1n1PDcJx9szin0kbBTqOzr5xwjqfV17zsnyRjAGw==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../workbuddy-auth/LICENSE`)
- The copy Lane ships: strips the empty `tool_calls: []` WorkBuddy puts on
  every reasoning delta, which an OpenAI-compatible client reads as the end of
  the reasoning block.

## `opencode-qoder-auth-0.2.73.tgz`

- Package: `@magpie-community/opencode-qoder-auth@0.2.73`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-qoder-auth/-/opencode-qoder-auth-0.2.73.tgz`
- Size: 88,880 bytes
- npm integrity:
  `sha512-m+PIQdnmKtWOB8uglotnDa17Xn7TH19MpikyOTj0o5dssR0S/HJwdWSFjumAMXejABa58+TVEmpryathyXKaSw==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (`LICENSE-CLIProxyAPI` copied to `../qoder-auth/LICENSE`)
- The copy Lane ships: the prompt-only fixes of 0.2.72–0.2.73 (`asAgentSDK`,
  `harnessComma`).

## `opencode-workbuddy-auth-0.2.37.tgz`

- Package: `@magpie-community/opencode-workbuddy-auth@0.2.37`
- Downloaded from: `https://registry.npmmirror.com/@magpie-community/opencode-workbuddy-auth/-/opencode-workbuddy-auth-0.2.37.tgz`
- Size: 102,072 bytes
- npm integrity:
  `sha512-z2rue4cQ01AkXHnC6K1DX8F2ygxKJO+Mb6Uiqgjl0Cy8+k3CyI0UyJWo3Wcfy1rhqZVVYhVm7gq+aV5Yeclnmw==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../workbuddy-auth/LICENSE`)
- The copy Lane ships: fixes a `kimi-k3.1-pro` call-only turn, which
  WorkBuddy refused with `400 Invalid request parameters`.

## `opencode-trae-auth-0.2.44.tgz`

- Package: `@magpie-community/opencode-trae-auth@0.2.44`
- Downloaded from: `https://registry.npmmirror.com/@magpie-community/opencode-trae-auth/-/opencode-trae-auth-0.2.44.tgz`
- Size: 89,018 bytes
- npm integrity:
  `sha512-Ceo8177Z0KAA+3OaR9t6NWWQ3hHB9wMmiwLJORm8eCJAxep/YcBXEJ4UwyjtsRaf8J6CUhAA0x7KiI+igRTIcQ==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../trae-auth/LICENSE`)
- The copy Lane ships: the enterprise-seat fixes of 0.2.41–0.2.44
  (upstream #1258).

## `opencode-workbuddy-auth-0.2.36.tgz`

- Package: `@magpie-community/opencode-workbuddy-auth@0.2.36`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-workbuddy-auth/-/opencode-workbuddy-auth-0.2.36.tgz`
- Size: 101,392 bytes
- npm integrity:
  `sha512-C6VIlWPB0pQlz0Hk7hZxpdohGHXn2m+jHWVWrosH2ZKcDVE21dxk0Ra8ZiPxc2DKeXX3+QD1MMLQJFtK1dosYg==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../workbuddy-auth/LICENSE`)

## `opencode-trae-auth-0.2.40.tgz`

- Package: `@magpie-community/opencode-trae-auth@0.2.40`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-trae-auth/-/opencode-trae-auth-0.2.40.tgz`
- Size: 86,585 bytes
- npm integrity:
  `sha512-uwfdg9BdCfj1J3pTJpGUGnzgru0Mmg/kcklEiCrhMAtkdg4/ltuMyNMnQcTWISNqK9ui07AimCxiIMPVzUZpJg==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../trae-auth/LICENSE`)

## `opencode-qoder-auth-0.2.71.tgz`

- Package: `@magpie-community/opencode-qoder-auth@0.2.71`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-qoder-auth/-/opencode-qoder-auth-0.2.71.tgz`
- Size: 87,771 bytes
- npm integrity:
  `sha512-g0o64YB6fhyDCcXi4abfXl7sypwwnGJRBhrwUIo0vW5eSVMevh+gcrFUaye+TlCQ9GZn5QgeKdOBwy4aPaLmPw==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (`LICENSE-CLIProxyAPI` copied to `../qoder-auth/LICENSE`)

## `opencode-workbuddy-auth-0.2.35.tgz`

- Package: `@magpie-community/opencode-workbuddy-auth@0.2.35`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-workbuddy-auth/-/opencode-workbuddy-auth-0.2.35.tgz`
- Size: 101,218 bytes
- npm integrity:
  `sha512-i3vnOmoxMg8Fk1LVhJ+jYLfTt83jmloTPJHkd6AzkfCVCkh/VbwM8w9yFr7IFHaSGJ2fwtcD5cAfMiPDXNmAjg==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../workbuddy-auth/LICENSE`)

## `opencode-workbuddy-auth-0.2.34.tgz`

- Package: `@magpie-community/opencode-workbuddy-auth@0.2.34`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-workbuddy-auth/-/opencode-workbuddy-auth-0.2.34.tgz`
- Size: 97,817 bytes
- npm integrity:
  `sha512-QgvuN+RtERT51UL7GgHo45YuCjVxMrscyk022zwOJEKh3uvg87Hzr6EeDh+k6AOkxNASBTsQqNdYgCUKIyVVWA==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../workbuddy-auth/LICENSE`)

## `opencode-workbuddy-auth-0.2.27.tgz`

- Package: `@magpie-community/opencode-workbuddy-auth@0.2.27`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-workbuddy-auth/-/opencode-workbuddy-auth-0.2.27.tgz`
- Size: 87,399 bytes
- npm integrity:
  `sha512-Z9cLrnrok3CsW/c++s1GJRy6EYIgADf/PC0MbplCXa9/Hbh/U6HRqUW+E+Vgfw+cLCOmbWDINex6ahqBfSgGeA==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../workbuddy-auth/LICENSE`)

## `opencode-trae-auth-0.2.38.tgz`

- Package: `@magpie-community/opencode-trae-auth@0.2.38`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-trae-auth/-/opencode-trae-auth-0.2.38.tgz`
- Size: 85,600 bytes
- npm integrity:
  `sha512-PCXkg2CljZblCoaMZfFKJoB0b2+I0+NRR3eTChzCZNvZFklOCbyAMh3hZaPJc0PauYUS9HslnB++EzImDKpe9w==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../trae-auth/LICENSE`)

## `opencode-qoder-auth-0.2.68.tgz`

- Package: `@magpie-community/opencode-qoder-auth@0.2.68`
- Downloaded from: `https://registry.npmjs.org/@magpie-community/opencode-qoder-auth/-/opencode-qoder-auth-0.2.68.tgz`
- Size: 86,514 bytes
- npm integrity:
  `sha512-GnQQlqKQrK/ITLqpElz99UZxmoRWxdvVaavN4LxOVHs6QmsYHheBPtQYGr1oPBrT03xvgzhI6zmArpXI5CRjxQ==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (`LICENSE-CLIProxyAPI` copied to `../qoder-auth/LICENSE`)

## `opencode-trae-auth-0.2.33.tgz`

- Package: `@magpie-community/opencode-trae-auth@0.2.33`
- Downloaded from: `https://registry.npmmirror.com/@magpie-community/opencode-trae-auth/-/opencode-trae-auth-0.2.33.tgz`
- Size: 78,456 bytes
- npm integrity:
  `sha512-/qifTc/65BRpHqBNv0UwxM1AUBv01Ax9gQB5fyYd9FnSCtcTCSRzRlsCaogv/60GOXaazpEIDul1fIy31LqB/w==`
- Verified on download: SHA-512 of this file equals the integrity above.
- License: MIT (upstream `LICENSE` copied to `../trae-auth/LICENSE`)

Verify any time with:

```sh
node -e "const c=require('crypto'),f=require('fs');for(const p of ['vendor/originals/opencode-workbuddy-auth-0.2.64.tgz','vendor/originals/opencode-trae-auth-0.2.65.tgz','vendor/originals/opencode-qoder-auth-0.2.94.tgz','vendor/originals/opencode-kiro-auth-0.1.55.tgz','vendor/originals/opencode-workbuddy-auth-0.2.52.tgz','vendor/originals/opencode-trae-auth-0.2.64.tgz','vendor/originals/opencode-qoder-auth-0.2.89.tgz','vendor/originals/opencode-kiro-auth-0.1.51.tgz','vendor/originals/opencode-kiro-auth-0.1.49.tgz','vendor/originals/opencode-workbuddy-auth-0.2.49.tgz','vendor/originals/opencode-trae-auth-0.2.61.tgz','vendor/originals/opencode-qoder-auth-0.2.84.tgz','vendor/originals/opencode-workbuddy-auth-0.2.47.tgz','vendor/originals/opencode-trae-auth-0.2.60.tgz','vendor/originals/opencode-qoder-auth-0.2.81.tgz','vendor/originals/opencode-workbuddy-auth-0.2.42.tgz','vendor/originals/opencode-trae-auth-0.2.57.tgz','vendor/originals/opencode-qoder-auth-0.2.74.tgz','vendor/originals/opencode-workbuddy-auth-0.2.38.tgz','vendor/originals/opencode-qoder-auth-0.2.73.tgz','vendor/originals/opencode-trae-auth-0.2.44.tgz','vendor/originals/opencode-trae-auth-0.2.38.tgz','vendor/originals/opencode-qoder-auth-0.2.68.tgz','vendor/originals/opencode-workbuddy-auth-0.2.35.tgz','vendor/originals/opencode-workbuddy-auth-0.2.34.tgz','vendor/originals/opencode-workbuddy-auth-0.2.27.tgz','vendor/originals/opencode-trae-auth-0.2.33.tgz','vendor/originals/opencode-qoder-auth-0.2.65.tgz'])console.log(p,'sha512-'+c.createHash('sha512').update(f.readFileSync(p)).digest('base64'))"
```
