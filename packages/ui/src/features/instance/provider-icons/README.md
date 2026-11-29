# Provider icons

Vendored files, served same-origin by the bundle (the CSP allows no other image origin).

| File          | Source                                                                                                                                                                                                                                                   | Licence                                    |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `daytona.png` | `packages/berth/assets/logos/daytona/icon-opaque.png` in [nc9/berth](https://github.com/nc9/berth) at commit `c7f7d8cfbb8ff022aa29335d325b5cbaac040473`, unchanged (sha256 `e8f8f9550be46b2e78b77aa3ebd4a3e9d951fa7f6ba1aa712b70d7e1908228ce`)           | berth is MIT. The mark belongs to Daytona. |
| `docker.svg`  | `icons/docker.svg` in [simple-icons](https://github.com/simple-icons/simple-icons) at commit `2890d4bd37a8a7262442a0d558325cd040217522`; the only change is `fill="#2496ED"` on the path, because an SVG used as an image cannot inherit the text colour | CC0 1.0. The mark belongs to Docker, Inc.  |

An unknown provider kind gets the neutral fallback icon drawn in `providers-page.tsx`.
