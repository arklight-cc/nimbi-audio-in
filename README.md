# nimbi-audio-in

The ears: the `hearing` module. It cuts the owner's voice (`voice.audio`, 16 kHz mono) into utterances, with loudness floors for quiet speech, and writes them down (`stt`): the quick transcript at the end, the accurate one on request, an early one at a short pause, and quick transcripts while watched. With a `turn` service it waits longer when the speaker is likely to go on. It judges nothing about meaning. Config: `[hearing]`; command: `vol`.

A module of nimbi. It depends only on the kernel (`@arklight/nimbi-kernel`).

```
pnpm install
pnpm test
```
