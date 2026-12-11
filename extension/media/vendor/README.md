# Vendored libraries

Bundled so the extension works offline and runs only code that was checked when it was added.

| File | Package | Version | npm integrity (of the package tarball) |
|---|---|---|---|
| `mermaid.min.js` | mermaid (`dist/mermaid.min.js`) | 11.17.2 | `sha512-V6K3C8EBdEsPFZXSKMJe6ppQOENxuHARr9GvHX4hh47lAbhMRD9qf4oEK7LoaRQxULMa80/qt5gHO73aCleBBg==` |

To update: `npm pack mermaid@<version>`, check the tarball against `npm view mermaid@<version> dist.integrity`, and copy `package/dist/mermaid.min.js` and `package/LICENSE` here.
