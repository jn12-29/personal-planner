# Personal Planner CLI

Install or upgrade with Node.js 24 or later.

```sh
npm install -g https://github.com/jn12-29/personal-planner/releases/latest/download/planner-cli.tgz
```

On the first connection, run the guided setup and enter the workspace address
from your browser. The Personal Agent settings page offers a copyable command
with the address prefilled. Setup checks connectivity, recommends authentication
when the gateway identifies it, and saves only after verifying Planner's API and
workspace. Cancelled or failed attempts keep the previous configuration.

```sh
planner --version
planner config
planner doctor
planner --help
planner overview
planner agent init ./planner-workspace
```

Use the address you can open in your browser. From another device, use the
workspace's approved private network address. Reinstalling preserves the saved
address, authentication profile and client ID. Update the server and CLI to the
same release. For a prerelease, use the download URL for its specific tag.

## Authentication

For first-time authentication, use `planner config`. To rotate an existing
credential, run the corresponding preset again. For example:

```sh
planner config auth set cloudflare
planner doctor
```

`cloudflare` asks for the service token's Client ID and Client Secret, `bearer`
asks for a token, `basic` asks for a username and password, and `custom` accepts
one JSON object such as `{"X-API-Key":"your-key"}`. Inputs are hidden. The CLI
saves one profile in its private `cli.json` and uses it automatically for the
exact HTTPS origin, including its port. It stops at redirects.

New credentials replace the saved profile only after a successful check of the
selected workspace. If possible, keep the old credential valid at the gateway
until the replacement works. `planner doctor` diagnoses reachability, HTTPS
trust, redirects, and access errors without saving changes.

Use `planner config auth show` to see which preset is active for the selected
server. `planner config show` shows the saved configuration status. Both hide
credentials. `planner config auth clear` removes the saved profile. Remove
injected values from the job's environment separately. Revoke the credential at
the issuing gateway when retiring it.

For unattended use, inject `PLANNER_AUTH_ORIGIN` (the exact HTTPS origin),
`PLANNER_AUTH_TYPE` (the preset below), and its inputs in the process environment.
With no saved address, the same `PLANNER_AUTH_ORIGIN` also selects the workspace.
Use `PLANNER_SERVER` or `--server` to select it explicitly.

| Preset | Environment inputs |
| --- | --- |
| `cloudflare` | `PLANNER_CF_CLIENT_ID`, `PLANNER_CF_CLIENT_SECRET` |
| `bearer` | `PLANNER_BEARER_TOKEN` |
| `basic` | `PLANNER_BASIC_USERNAME`, `PLANNER_BASIC_PASSWORD` |
| `custom` | `PLANNER_AUTH_HEADERS` as a JSON object of string values |

Check a job's settings with `planner doctor --json`. Environment authentication
takes precedence at its bound origin and is never saved. If the job needs to
persist only its address, `planner config set server URL` verifies the connection
before saving. A server without authentication needs only its address.

Use `planner search TEXT --scope pending` to check existing proposals. Use `planner changes load intent.json` to append a batch for review. Pending items and records keep their IDs across devices and after approval. Use `changes edit` or `changes withdraw` for a single proposal, and `changes list` or `changes show` to inspect the shared review.
Use `changes preview --select GROUP_ID` to inspect the combined changes and any additional prerequisite groups in `required`. Once the full selection is authorized, pass the saved preview to `changes apply --file preview.json`. Other groups stay pending. See `planner changes --help` for syntax and `planner describe --json` for schemas.

MIT licensed. See [LICENSE](LICENSE).
