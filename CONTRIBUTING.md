# Contributing

Thanks for helping. Bug reports, fixes and questions are all welcome; security problems go privately, as
[SECURITY.md](SECURITY.md) says. The project's web page is <https://btcpuzzlebox.github.io/btc-puzzle-box/>.

## Build and test

You need Node 24, `g++`, `make` and Python 3. No GPU is needed for the tests.

```bash
npm ci
npm test          # CPU build of the native worker and its tests, the JS tests, the app smoke test in both engines
npm start         # the app from source (development only, starts with --no-sandbox)
```

The CUDA engine needs the CUDA toolkit (`nvcc`): `npm run build:native`, then see [docs/NATIVE.md](docs/NATIVE.md).
GitHub Actions runs `npm test` on every push and pull request.

## How the code is written

- **Words:** [CONTEXT.md](CONTEXT.md) is the glossary. Use its words on screen and in code (a *key found*, the
  *payout address*, a *claim*, *GPU load*), and the words it says to avoid nowhere.
- **Decisions** that are hard to reverse get a short record in [docs/adr/](docs/adr/).
- **On screen:** plain words, from the user's side. Say what happened and what to do about it; never hide the odds.
- **Comments** say why, not what. Each file starts with what it is for.
- **Tests** come with every change in behaviour. Many tests check wiring by reading the source, so a rename may need
  a test change too.
- **Nothing personal in the repository:** no home paths, names, keys or addresses of your own in code, fixtures or
  logs. Never commit a private key, a claim key file or a `config.json`.

## Pull requests

Keep each one to one change, run `npm test` first, and say in the description what you checked by hand (for example,
the app on a real GPU), since the tests run without one.
