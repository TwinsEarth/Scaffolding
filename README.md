# Scaffolding — TwinsEarth HARNESS

[![Release](https://img.shields.io/github/v/release/TwinsEarth/Scaffolding?include_prereleases&label=release&color=orange)](https://github.com/TwinsEarth/Scaffolding/releases)
![Platform](https://img.shields.io/badge/platform-macOS%20arm64%20%7C%20Linux%20x64-lightgrey)
![DSH](https://img.shields.io/badge/DSH-v0.4.0--rc.1-blue)
![Rattle](https://img.shields.io/badge/Rattle-Rust-purple)
![LayerFS](https://img.shields.io/badge/LayerFS-v2.0.1-teal)
[![License](https://img.shields.io/github/license/TwinsEarth/Scaffolding?label=license&color=blue)](LICENSE)

English | [中文](README.zh.md)

Scaffolding v3.2.8 is built from the official DeepSeek Harness `dsh-v0.2.3-alpha.4` source plus the Scaffold V2 client-mode patches. This repository is independently maintained by TwinsEarth and uses the dedicated `https://fleet.geefish.cn/Scaffolding-relay` update mirror; it does not share the Weng Relay service.

The sections below preserve the upstream build and development documentation.

## Upstream: DeepSeek Harness

DeepSeek Harness (`dsh`) is an open-source agent harness developed by [DeepSeek AI](https://deepseek.com).

It is built on an **everything-is-a-plugin** architecture and powered by [Cordis](https://github.com/cordiverse/cordis), whose design is described in [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512).

Documentation: [https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## Developer preview

DeepSeek Harness is in _developer preview_ and iterating rapidly. **THERE WILL BE COMPATIBILITY-BREAKING CHANGES.**

Review the [safety notice](SAFETY.md) before running the project.

## Run

### Run from `npm`

Install `Node.js`, then run:

```sh
npx @deepseek-ai/dsh web
```

The command starts the Web UI at `http://127.0.0.1:3080` by default and opens it in the default browser for a local launch. An SSH launch only prints the host URL because the SSH client or editor owns the local forwarded address. Pass `--no-open` to run the server without opening a browser. See [Web UI guide](docs/user/guide/index.md).

### Run from source

To run from a repository checkout:

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` prepares the repository artifacts. `pnpm dsh web` uses those built artifacts without rebuilding.

## Community and support

- Submit feedback or bug reports through [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions).
- Add the [`dsh-plugin`](https://github.com/topics/dsh-plugin) topic to your plugin repository for discoverability.
- Join <a href="https://discord.gg/4MrtZUhpxg">DeepSeek Harness Discord community</a>.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

Start with the [development guide](docs/development.md) and [architecture documentation](docs/architecture.md).

`pnpm run dev:web` builds, serves, and rebuilds client bundles on source edits in one terminal, and `make help` lists the matching Make targets for Web and Desktop; the guide's application commands section owns the full table.

For agents, follow [AGENTS.md](AGENTS.md).

## Citation

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
