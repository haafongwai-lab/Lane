# Vendored Trae auth plugin

index.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-trae-auth@0.2.44`, as published on npm.
SHA-256: `860A23F8F3A45D7DAC258ABD32E6685E51FB75880845C22429A41F2FFA329EB8`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/trae>
- Version: `0.2.44`
- License: MIT — see `LICENSE` (Copyright (c) 2026 magpie-community contributors)
- Why: a fresh clone must build and run even if the registry is unreachable.

Lane loads this file directly by path from `src/trae.js`; it is not an npm
dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

- `modelOf` marks a model whose `display_contact_config.access.data.identity_list`
  does not include the free tier (`0`) with `needsSubscription: true`. Trae CN
  serves those models only to paid identities, and asking for one on a free
  account answers `4001` on every function. The list Lane shows uses this flag
  to filter them; a model whose entry says nothing carries no flag.

## What 0.2.44 adds

Four releases of enterprise-seat fixes (upstream issue #1258), none of which
touch a personal seat or a Trae preset:

- an enterprise model is recognised by `config_source: 2` and listed even
  though it is not a Trae preset, instead of being dropped with the custom
  models;
- the chat body names `config_source`, `is_custom_model`, `model_name` and
  `provider`, which is the shape Trae CN 3.4.20's own `llm_utils_chat`
  request sends; without them every function answered `4001` / `4023`;
- `max_tokens` is sent whenever the model list gives the model one, so an
  enterprise seat's replies stop being cut at 2000 output tokens;
- a refused chat names the model, the functions tried and the host, and says
  when the account's own list does not carry that model id.
