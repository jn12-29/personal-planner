# Personal Planner CLI

Install or upgrade with Node.js 24 or later.

```sh
npm install -g https://github.com/jn12-29/personal-planner/releases/latest/download/planner-cli.tgz
```

On the first connection, set the address of your workspace.

```sh
planner --version
planner config set server http://127.0.0.1:5173
planner doctor
planner --help
planner overview
planner agent init ./planner-workspace
```

Use the address you can open in your browser. From another device, use the
workspace's approved private network address. Reinstalling preserves the saved
address and client ID. For a prerelease, use the download URL for its specific tag.

Use `planner changes load intent.json` to send a short JSON intent for review.
See `planner changes --help` for examples and `planner describe --json` for schemas.

MIT licensed. See [LICENSE](LICENSE).
