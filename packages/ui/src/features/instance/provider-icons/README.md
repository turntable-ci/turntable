# Provider icons

Berth logos are not here: `scripts/berth-snapshot.ts` copies them to `packages/ui/assets/berth/` and generates `berth-logos.generated.ts`. This folder holds only the local fallback for a provider berth does not have yet. Remove it when berth#30 adds docker and the snapshot carries its logo.

| File         | Source                                                                                                                                                                                                                                                   | Licence                                   |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `docker.svg` | `icons/docker.svg` in [simple-icons](https://github.com/simple-icons/simple-icons) at commit `2890d4bd37a8a7262442a0d558325cd040217522`; the only change is `fill="#2496ED"` on the path, because an SVG used as an image cannot inherit the text colour | CC0 1.0. The mark belongs to Docker, Inc. |

An unknown provider kind gets the neutral fallback icon drawn in `providers-page.tsx`.
