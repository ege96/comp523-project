# Results

Measured on 2026-12-07 with the tools in this folder (see [README.md](README.md)), at commit f2d405e. These are **local** numbers, not the live site.

## Environment

One machine (AMD Ryzen 7 7800X3D, Docker 29.10 under WSL2) running containers with the CloudApps pods' limits. Each service has its own physical core, and swap is off.

| | Limits |
|---|---|
| db | `pgvector/pgvector:pg16` (PostgreSQL 16.16, pgvector 0.8.7), 0.5 CPU / 512 MiB |
| api | 1 CPU / 768 MiB, local e5-small on 1 thread |
| worker | 2 CPU / 1 GiB, e5-small on 2 threads, batch 4 |
| Load client | separate cores from every service |

Search data is real text: FLEURS Nepali and English sentences and Wikipedia ne/en passages, embedded with e5-small (about 40% Nepali). Search uses the HNSW halfvec index with `ef_search` 1000.

## Search latency, one search at a time

Client-measured `GET /api/search` as a visitor, so each time includes embedding the query on the api's one CPU. 953 queries (`queries.txt` plus 903 labelled Nepali/English queries), 2 passes after a warm-up, repeated on 2 fresh api starts: 3,812 requests per size, 0 errors.

| Size | Vectors | Interviews | Database | p50 / p95 |
|---|---|---|---|---|
| 1x | 3,052 | 327 | 61 MB | 40 / 57 ms |
| 10x | 30,012 | 4,892 | 424 MB | 34 / 49 ms |
| 30x | 90,000 | 17,151 | 1,175 MB | 64 / 180 ms |

**The database pod runs out of memory at 30x.** The 1.2 GB database doesn't fit in 512 MiB: the pod sat at its limit for the whole run, almost all of it page cache, and the kernel reclaimed memory about 164,000 times. Nothing was killed, but the cache misses are why p95 nearly quadruples from 10x.

## Load: one api pod at 10x

`search_load.js PROFILE=ceiling`: the arrival rate rises in one-minute steps from 1 to 30 searches/s, with 10% of searches also opening an interview. The bar is p95 under 500 ms, under 1% errors and no dropped requests.

| Arrival rate | Search p50 / p95 | |
|---|---|---|
| 10 /s | 30 / 51 ms | |
| 16 /s | 30 / 121 ms | |
| 20 /s | 31 / 245 ms | highest rate within the bar |
| 22 /s | 33 / 506 ms | over the bar |
| 30 /s | 5,453 / 7,365 ms | served 27.6 /s, 0 errors |

**About 20 searches/s per api pod within the bar, and about 27 flat out.** None of the 15,689 requests failed; past 20/s requests queue rather than error. The api's one CPU is the limit.

## Worker: processing time per recording hour

60-minute recordings, each run twice, with offline transcription and translation so the times cover our own processing and not a provider's. Embeddings use the real local model.

| Recording | Ingest to done | Decode and cut | Index (embed) | Playback copy | CPU |
|---|---|---|---|---|---|
| MP3, 128 kbit/s | 36 s | 11 s | 2 s | 22 s (AAC, 85 kbit/s) | 50 CPU-s |
| 720p25 video, 1.9 Mbit/s | 362-366 s | 11 s | 2 s | 347-349 s (H.264, 1.6 Mbit/s) | 690 CPU-s |

So, apart from the provider's own time, an hour of audio is ready in about **36 seconds** and an hour of 720p video in about **6 minutes**, nearly all of it the browser-friendly video copy. Embedding runs at 18.5 passages/s. Worker memory reached its 1 GiB limit in every run, mostly page cache; nothing was killed and no job failed or retried.

## Media start and seek

`media_timing.js`: Playwright Chromium 159 against the api, a cold cache on each of 10 runs per row. "Start" runs from setting the source to `playing`; "seek" jumps to 30:00.

| Media | Network | Start, median / max | Seek, median / max |
|---|---|---|---|
| Audio M4A | unthrottled | 27 / 46 ms | 10 / 20 ms |
| 720p video | unthrottled | 71 / 105 ms | 35 / 53 ms |
| Audio M4A | 1.5 Mbit/s, 300 ms RTT | 3.8 / 3.8 s | 0.49 / 0.79 s |
| 720p video | 1.5 Mbit/s, 300 ms RTT | 16.6 / 16.6 s | 1.37 / 1.68 s |

Seeking stays under two seconds on the slow link because playback copies use `+faststart`, keyframes every 2 s and range requests. The slow video start is the 1.6 Mbit/s copy on a 1.5 Mbit/s link.

## What is not covered

- **The live CloudApps site.** Its CPUs are slower per core than this desktop, so expect live latency to be higher and throughput lower than shown here. Never load-test it.
- **Real transcription and translation providers.** Their time is the provider's and isn't included above.
- **Real interview media.** The recordings are synthetic speech and a test pattern; real interview video usually compresses better and encodes faster.
- **Concurrent load at 1x and 30x**, rates above 30 searches/s, and search relevance.
- **HTTP/2, nginx and the OpenShift router.** The api was called directly.
