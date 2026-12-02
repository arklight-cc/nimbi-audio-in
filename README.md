# nimbi-audio-in

The ears: the `hearing` module. It cuts the owner's voice (`voice.audio`, 16 kHz mono) into utterances, with loudness floors for quiet speech, and writes them down (`stt`): the quick transcript at the end, the accurate one on request, an early one at a short pause, and quick transcripts while watched. With a `turn` service it waits longer when the speaker is likely to go on. It judges nothing about meaning. Config: `[hearing]`; command: `vol`.

A module of nimbi. It depends only on the kernel (`@arklight/nimbi-kernel`).

```
pnpm install
pnpm test
```

## License

nimbi-audio-in is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General
Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option)
any later version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the
implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE).

If you run a changed version for others to use over a network (a bot, a service), you must offer them its source
(the license's section 13).
