// The rate tables of the fal models priced at the settings a job names (fal-price.ts tableBound): each model's rates
// as its fal model page states them, and the fields, values and defaults its fal OpenAPI gives them (both read
// 2026-12-10; `quote` is the page's price sentence). Each `rates` key is each setting's value as JSON writes it, joined
// with "|" in `settings` order, then the length for a table with `per_length`. Generated from those pages: change a
// rate here only to match its page.
import type { RateTable } from "./fal-price.js";

export const RATE_TABLES: readonly RateTable[] = [
 {
  "id": "alibaba/happy-horse/image-to-video",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.14,
   "\"1080p\"": 0.28
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of 720p video you generated, you will be charged $0.14/second. For 1080p video you will be charged $0.28/second."
 },
 {
  "id": "alibaba/happy-horse/reference-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.14,
   "\"1080p\"": 0.28
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of 720p video you generated, you will be charged $0.14/second. For 1080p video you will be charged $0.28/second."
 },
 {
  "id": "alibaba/happy-horse/text-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.14,
   "\"1080p\"": 0.28
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of 720p video you generated, you will be charged $0.14/second. For 1080p video you will be charged $0.28/second."
 },
 {
  "id": "alibaba/happy-horse/v1.1/image-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.14,
   "\"1080p\"": 0.18
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of 720p video you generated, you will be charged $0.14/second. For 1080p video you will be charged $0.18/second."
 },
 {
  "id": "alibaba/happy-horse/v1.1/reference-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.14,
   "\"1080p\"": 0.18
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of 720p video you generated, you will be charged $0.14/second. For 1080p video you will be charged $0.18/second."
 },
 {
  "id": "alibaba/happy-horse/v1.1/text-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.14,
   "\"1080p\"": 0.18
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of 720p video you generated, you will be charged $0.14/second. For 1080p video you will be charged $0.18/second."
 },
 {
  "id": "alibaba/happy-wan/image-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.05,
   "\"720p\"": 0.1,
   "\"1080p\"": 0.2
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 45,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   }
  ],
  "quote": "Billing includes generated video, charged at the output resolution: $0.05/sec at 480p, $0.10/sec at 720p, and $0.20/sec at 1080p. Reference images and audio incur no additional charge. [The family's model pages state these per-second rates for every Happy Wan endpoint; a limited-time 50% offer is not applied.]"
 },
 {
  "id": "alibaba/happy-wan/prime/image-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   },
   {
    "field": "hdr",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"|false": 0.068,
   "\"720p\"|false": 0.14,
   "\"1080p\"|false": 0.28,
   "\"4k\"|false": 0.51,
   "\"4k\"|true": 0.59
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 45,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   }
  ],
  "quote": "Before discounts, each second of output costs $0.068 at 480p, $0.14 at 720p, $0.28 at 1080p, $0.51 at 4K, or $0.59 at 4K HDR. Input images are free. A 5-second video costs $2.55 at 4K or $2.95 at 4K HDR. [A limited-time 50% offer is not applied.]"
 },
 {
  "id": "alibaba/happy-wan/prime/reference-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   },
   {
    "field": "hdr",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"|false": 0.068,
   "\"720p\"|false": 0.14,
   "\"1080p\"|false": 0.28,
   "\"4k\"|false": 0.51,
   "\"4k\"|true": 0.59
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 45,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   },
   {
    "field": "reference_video_urls",
    "present": true,
    "why": "fal bills each reference video's seconds too, at the output resolution, and their length is not read here"
   }
  ],
  "quote": "Before discounts, each second of output costs $0.068 at 480p, $0.14 at 720p, $0.28 at 1080p, $0.51 at 4K, or $0.59 at 4K HDR. Reference video costs $0.0408/sec at 480p, $0.084/sec at 720p, $0.168/sec at 1080p, or $0.31/sec at 4K and 4K HDR, based on the output resolution. Reference images and audio are free. With 5 seconds of re [A limited-time 50% offer is not applied.]"
 },
 {
  "id": "alibaba/happy-wan/prime/text-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   },
   {
    "field": "hdr",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"|false": 0.068,
   "\"720p\"|false": 0.14,
   "\"1080p\"|false": 0.28,
   "\"4k\"|false": 0.51,
   "\"4k\"|true": 0.59
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 45,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   }
  ],
  "quote": "Before discounts, each second of output costs $0.068 at 480p, $0.14 at 720p, $0.28 at 1080p, $0.51 at 4K, or $0.59 at 4K HDR. A 5-second video costs $2.55 at 4K or $2.95 at 4K HDR. [A limited-time 50% offer is not applied.]"
 },
 {
  "id": "alibaba/happy-wan/reference-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.05,
   "\"720p\"": 0.1,
   "\"1080p\"": 0.2
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 45,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   },
   {
    "field": "reference_video_urls",
    "present": true,
    "why": "fal bills each reference video's seconds too, at the output resolution, and their length is not read here"
   }
  ],
  "quote": "Billing includes generated video and input reference-video duration, both, charged at the output resolution: $0.05/sec at 480p, $0.10/sec at 720p, and $0.20/sec at 1080p. Reference images and audio incur no additional charge. A 5-second output with 5 seconds of reference video costs $1.00 at 720p. [The family's model pages state these per-second rates for every Happy Wan endpoint; a limited-time 50% offer is not applied.]"
 },
 {
  "id": "alibaba/happy-wan/text-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.05,
   "\"720p\"": 0.1,
   "\"1080p\"": 0.2
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 45,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   }
  ],
  "quote": "Billing includes generated video, charged at the output resolution: $0.05/sec at 480p, $0.10/sec at 720p, and $0.20/sec at 1080p. Reference images and audio incur no additional charge. [The family's model pages state these per-second rates for every Happy Wan endpoint; a limited-time 50% offer is not applied.]"
 },
 {
  "id": "alibaba/happy-wan/us/prime/image-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.068,
   "\"720p\"": 0.14,
   "\"1080p\"": 0.28
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 45,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   }
  ],
  "quote": "Generated video costs $0.068/sec at 480p, $0.14/sec at 720p, and $0.28/sec at 1080p. A 5-second video costs $0.34, $0.70, or $1.40, respectively. [A limited-time 50% offer is not applied.]"
 },
 {
  "id": "alibaba/happy-wan/us/prime/reference-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.068,
   "\"720p\"": 0.14,
   "\"1080p\"": 0.28
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 45,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   },
   {
    "field": "reference_video_urls",
    "present": true,
    "why": "fal bills each reference video's seconds too, at the output resolution, and their length is not read here"
   }
  ],
  "quote": "Generated video costs $0.068/sec at 480p, $0.14/sec at 720p, and $0.28/sec at 1080p. Input video is billed at the output resolution at $0.0408/sec for 480p, $0.084/sec for 720p, and $0.168/sec for 1080p. A 5-second output with 5 seconds of reference video costs $1.12 at 720p. [A limited-time 50% offer is not applied.]"
 },
 {
  "id": "alibaba/happy-wan/us/prime/text-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.068,
   "\"720p\"": 0.14,
   "\"1080p\"": 0.28
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 45,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   }
  ],
  "quote": "Generated video costs $0.068/sec at 480p, $0.14/sec at 720p, and $0.28/sec at 1080p. A 5-second video costs $0.34, $0.70, or $1.40, respectively. [A limited-time 50% offer is not applied.]"
 },
 {
  "id": "alibaba/qwen-image-3/edit",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_size",
    "default": null,
    "values": [
     null,
     "square_hd",
     "square",
     "portrait_4_3",
     "portrait_16_9",
     "landscape_4_3",
     "landscape_16_9"
    ],
    "default_unknown": true,
    "area": {
     "min": 262144,
     "max": 4194304,
     "tiers": [
      {
       "most": 4194304,
       "key": "null"
      }
     ]
    }
   }
  ],
  "rates": {
   "null": 0.075,
   "\"square_hd\"": 0.04,
   "\"square\"": 0.04,
   "\"portrait_4_3\"": 0.04,
   "\"portrait_16_9\"": 0.04,
   "\"landscape_4_3\"": 0.04,
   "\"landscape_16_9\"": 0.04
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 6
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.04 per generated image at 1K resolution, and $0.075 per generated image at 2K resolution."
 },
 {
  "id": "alibaba/qwen-image-3/text-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_size",
    "default": "square_hd",
    "values": [
     "square_hd",
     "square",
     "portrait_4_3",
     "portrait_16_9",
     "landscape_4_3",
     "landscape_16_9"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"square_hd\"": 0.04,
   "\"square\"": 0.04,
   "\"portrait_4_3\"": 0.04,
   "\"portrait_16_9\"": 0.04,
   "\"landscape_4_3\"": 0.04,
   "\"landscape_16_9\"": 0.04
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 6
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.04 per generated image at 1K resolution, and $0.075 per generated image at 2K resolution."
 },
 {
  "id": "alibaba/wan-3.0-prime/image-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.068,
   "\"720p\"": 0.14,
   "\"1080p\"": 0.28
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   }
  ],
  "quote": "Billing is calculated per second of video generated: $0.068 at 480p, $0.14 at 720p, or $0.28 at 1080p. For example, a 5-second video at 720p costs $0.70. Pricing is subject to change."
 },
 {
  "id": "alibaba/wan-3.0-prime/reference-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.068,
   "\"720p\"": 0.14,
   "\"1080p\"": 0.28
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   },
   {
    "field": "reference_video_urls",
    "present": true,
    "why": "fal bills each reference video's seconds too, and their length is not read here"
   }
  ],
  "quote": "Billing is calculated per second of video generated: $0.068 at 480p, $0.14 at 720p, or $0.28 at 1080p. For example, a 5-second video at 720p costs $0.70. Pricing is subject to change. [Input reference video is billed too, per its OpenAPI, and is refused.]"
 },
 {
  "id": "alibaba/wan-3.0-prime/text-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.068,
   "\"720p\"": 0.14,
   "\"1080p\"": 0.28
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   }
  ],
  "quote": "Billing is calculated per second of video generated: $0.068 at 480p, $0.14 at 720p, or $0.28 at 1080p. For example, a 5-second video at 720p costs $0.70. Pricing is subject to change."
 },
 {
  "id": "alibaba/wan-3.0/image-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.05,
   "\"720p\"": 0.1,
   "\"1080p\"": 0.2
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   }
  ],
  "quote": "For every second of video you generate, you will be charged $0.05 480p, $0.10 720p, or $0.20 1080p. For example, a 5s video at 720p will cost $0.50. Pricing is subject to change."
 },
 {
  "id": "alibaba/wan-3.0/reference-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.05,
   "\"720p\"": 0.1,
   "\"1080p\"": 0.2
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   },
   {
    "field": "reference_video_urls",
    "present": true,
    "why": "fal bills each reference video's seconds too, and their length is not read here"
   }
  ],
  "quote": "For every second of video you generate, you will be charged $0.05 480p, $0.10 720p, or $0.20 1080p. For example, a 5s video at 720p will cost $0.50. Pricing is subject to change."
 },
 {
  "id": "alibaba/wan-3.0/text-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.05,
   "\"720p\"": 0.1,
   "\"1080p\"": 0.2
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "null": true,
    "why": "null lets the model choose the length from the prompt and any reference media"
   }
  ],
  "quote": "For every second of video you generate, you will be charged $0.05 480p, $0.10 720p, or $0.20 1080p. For example, a 5s video at 720p will cost $0.50. Pricing is subject to change."
 },
 {
  "id": "blackforestlabs/flux-3-max/image-to-video",
  "unit": "seconds",
  "base": 0.085,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "2K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.17,
   "\"1080p\"": 0.29,
   "\"2K\"": 0.4,
   "\"4K\"": 0.8
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of generated video. Video costs $0.17 per second at 720p, $0.29 per second at 1080p, $0.40 per second at 2K and $0.80 per second at 4K. A 10-second video at 720p costs $1.70."
 },
 {
  "id": "blackforestlabs/flux-3-max/keyframes-to-video",
  "unit": "seconds",
  "base": 0.085,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "2K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.17,
   "\"1080p\"": 0.29,
   "\"2K\"": 0.4,
   "\"4K\"": 0.8
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of generated video. Video costs $0.17 per second at 720p, $0.29 per second at 1080p, $0.40 per second at 2K and $0.80 per second at 4K. A 10-second video at 720p costs $1.70."
 },
 {
  "id": "blackforestlabs/flux-3-max/text-to-video",
  "unit": "seconds",
  "base": 0.085,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "2K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.17,
   "\"1080p\"": 0.29,
   "\"2K\"": 0.4,
   "\"4K\"": 0.8
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of generated video. Video costs $0.17 per second at 720p, $0.29 per second at 1080p, $0.40 per second at 2K and $0.80 per second at 4K. A 10-second video at 720p costs $1.70."
 },
 {
  "id": "blackforestlabs/flux-3.1/fast/image-to-video",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.1,
   "\"1080p\"": 0.2,
   "\"1440p\"": 0.26,
   "\"2160p\"": 0.39
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.10 per second at 720p, $0.20 at 1080p, $0.26 at 1440p, and $0.39 at 4K. A 5-second video at 720p costs $0.50. The price depends only on the selected `resolution` and the video length; aspect ratio does not change it."
 },
 {
  "id": "blackforestlabs/flux-3.1/fast/reference-to-video",
  "unit": "seconds",
  "base": 0.11,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.11,
   "\"1080p\"": 0.21,
   "\"1440p\"": 0.28,
   "\"2160p\"": 0.42
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.11 per second at 720p, $0.21 at 1080p, $0.28 at 1440p, and $0.42 at 4K. A 5-second video at 720p costs $0.55. The price depends only on the selected `resolution` and the video length; reference images, videos and audio are not billed."
 },
 {
  "id": "blackforestlabs/flux-3.1/fast/text-to-video",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.1,
   "\"1080p\"": 0.2,
   "\"1440p\"": 0.26,
   "\"2160p\"": 0.39
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.10 per second at 720p, $0.20 at 1080p, $0.26 at 1440p, and $0.39 at 4K. A 5-second video at 720p costs $0.50. The price depends only on the selected `resolution` and the video length; aspect ratio does not change it."
 },
 {
  "id": "blackforestlabs/flux-3.1/image-to-video",
  "unit": "seconds",
  "base": 0.12,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.12,
   "\"1080p\"": 0.22,
   "\"1440p\"": 0.28,
   "\"2160p\"": 0.41
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.12 per second at 720p, $0.22 at 1080p, $0.28 at 1440p, and $0.41 at 4K. A 5-second video at 720p costs $0.60. The price depends only on the selected `resolution` and the video length; aspect ratio does not change it."
 },
 {
  "id": "blackforestlabs/flux-3.1/reference-to-video",
  "unit": "seconds",
  "base": 0.13,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.13,
   "\"1080p\"": 0.23,
   "\"1440p\"": 0.3,
   "\"2160p\"": 0.44
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.13 per second at 720p, $0.23 at 1080p, $0.30 at 1440p, and $0.44 at 4K. A 5-second video at 720p costs $0.65. The price depends only on the selected `resolution` and the video length; reference images, videos and audio are not billed."
 },
 {
  "id": "blackforestlabs/flux-3.1/text-to-video",
  "unit": "seconds",
  "base": 0.12,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.12,
   "\"1080p\"": 0.22,
   "\"1440p\"": 0.28,
   "\"2160p\"": 0.41
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.12 per second at 720p, $0.22 at 1080p, $0.28 at 1440p, and $0.41 at 4K. A 5-second video at 720p costs $0.60. The price depends only on the selected `resolution` and the video length; aspect ratio does not change it."
 },
 {
  "id": "blackforestlabs/flux-3/extend-video",
  "unit": "seconds",
  "base": 0.205,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.41,
   "\"1080p\"": 0.53
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will be charged at $0.41 per second of generated video at 720p, and $0.53 per second at 1080p."
 },
 {
  "id": "blackforestlabs/flux-3/extend-video/draft",
  "unit": "seconds",
  "base": 0.06,
  "settings": [],
  "rates": {
   "": 0.12
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will be charged at $0.12 per second of generated draft video (720p)."
 },
 {
  "id": "blackforestlabs/flux-3/first-last-frame-to-video",
  "unit": "seconds",
  "base": 0.085,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.17,
   "\"1080p\"": 0.29
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will be charged at $0.17 per second of generated video at 720p, and $0.29 per second at 1080p."
 },
 {
  "id": "blackforestlabs/flux-3/first-last-frame-to-video/draft",
  "unit": "seconds",
  "base": 0.03,
  "settings": [],
  "rates": {
   "": 0.06
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will be charged at $0.06 per second of generated draft video (720p)."
 },
 {
  "id": "blackforestlabs/flux-3/image-to-video",
  "unit": "seconds",
  "base": 0.085,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.17,
   "\"1080p\"": 0.29,
   "\"1440p\"": 0.32,
   "\"2160p\"": 0.47
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will be charged at $0.17 per second of generated video at 720p, $0.29 per second at 1080p, $0.32 per second at 2K (1440p), and $0.47 per second at 4K (2160p)."
 },
 {
  "id": "blackforestlabs/flux-3/image-to-video/draft",
  "unit": "seconds",
  "base": 0.03,
  "settings": [],
  "rates": {
   "": 0.06
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will be charged at $0.06 per second of generated draft video (720p)."
 },
 {
  "id": "blackforestlabs/flux-3/keyframes-to-video",
  "unit": "seconds",
  "base": 0.085,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.17,
   "\"1080p\"": 0.29
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will be charged at $0.17 per second of generated video at 720p, and $0.29 per second at 1080p."
 },
 {
  "id": "blackforestlabs/flux-3/keyframes-to-video/draft",
  "unit": "seconds",
  "base": 0.03,
  "settings": [],
  "rates": {
   "": 0.06
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will be charged at $0.06 per second of generated draft video (720p)."
 },
 {
  "id": "blackforestlabs/flux-3/text-to-video",
  "unit": "seconds",
  "base": 0.085,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.17,
   "\"1080p\"": 0.29,
   "\"1440p\"": 0.32,
   "\"2160p\"": 0.47
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will be charged at $0.17 per second of generated video at 720p, $0.29 per second at 1080p, $0.32 per second at 2K (1440p), and $0.47 per second at 4K (2160p)."
 },
 {
  "id": "blackforestlabs/flux-3/text-to-video/draft",
  "unit": "seconds",
  "base": 0.03,
  "settings": [],
  "rates": {
   "": 0.06
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 5,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will be charged at $0.06 per second of generated draft video (720p)."
 },
 {
  "id": "bytedance/seedream/v5.5/edit",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_size",
    "default": "auto_2K",
    "values": [
     "auto_1K",
     "auto_1.5K",
     "auto_2K"
    ],
    "default_unknown": false,
    "area": {
     "min": 921600,
     "max": 8294400,
     "tiers": [
      {
       "most": 2601123,
       "key": "\"auto_1.5K\""
      },
      {
       "most": 4624220,
       "key": "\"auto_2K\""
      },
      {
       "most": 8294400,
       "key": "\"4K\""
      }
     ]
    }
   }
  ],
  "rates": {
   "\"auto_1K\"": 0.03,
   "\"auto_1.5K\"": 0.03,
   "\"auto_2K\"": 0.0525,
   "\"4K\"": 0.1185
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 6
  },
  "seconds": null,
  "per_length": null,
  "extras": [
   {
    "what": "input image (per output)",
    "lists": [
     "image_urls"
    ],
    "singles": [],
    "usd": 0.012,
    "per_output": true,
    "skip_first": false
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per output image, including an input-image fee for each output generated. Each output costs $0.03 at 1K or 1.5K, $0.0525 at 2K, or $0.1185 at 4K, plus $0.012 per input image per output. For custom dimensions, the output rate is $0.03 up to and including 2,601,123 pixels, $0.0525 up to and including 4,624,220 pixels, and $0.1185 up to and including 8,294,400 pixels (3840\u00d72160). For example, with 2 input images, one output costs $0.054 at 1.5K, $0.0765 at 2K or $0.1425 at 4K; two outputs cost $0.108, $0.153 or $0.285, respectively."
 },
 {
  "id": "bytedance/seedream/v5.5/layerize",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_size",
    "default": "auto",
    "values": [
     "auto",
     "auto_1K",
     "auto_1.5K",
     "auto_2K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"auto\"": 0.0405,
   "\"auto_1K\"": 0.03,
   "\"auto_1.5K\"": 0.03,
   "\"auto_2K\"": 0.0405
  },
  "per": "output",
  "count": {
   "field": "max_images",
   "default": 30,
   "min": 2,
   "max": 100
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0.012,
  "refuse_when": [],
  "booked_by": "images",
  "quote": "Billing is calculated per returned output image, including the base image and every separated layer, plus $0.012 for the input image once per request. Each output costs $0.03 at 1K or 1.5K, or $0.0405 at 2K. With auto resolution, the base image determines the rate for all outputs: $0.03 each up to and including 2,610,000 pixels, or $0.0405 each above that area. For example, a request returning 3 images total (one base image and two layers) costs $0.102 at 1.5K or $0.1335 at 2K."
 },
 {
  "id": "bytedance/seedream/v5.5/text-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_size",
    "default": "auto_2K",
    "values": [
     "auto_1K",
     "auto_1.5K",
     "auto_2K"
    ],
    "default_unknown": false,
    "area": {
     "min": 921600,
     "max": 8294400,
     "tiers": [
      {
       "most": 2601123,
       "key": "\"auto_1.5K\""
      },
      {
       "most": 4624220,
       "key": "\"auto_2K\""
      },
      {
       "most": 8294400,
       "key": "\"4K\""
      }
     ]
    }
   }
  ],
  "rates": {
   "\"auto_1K\"": 0.03,
   "\"auto_1.5K\"": 0.03,
   "\"auto_2K\"": 0.0525,
   "\"4K\"": 0.1185
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 6
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per output image. Each image costs $0.03 at 1K or 1.5K, $0.0525 at 2K, or $0.1185 at 4K. For custom dimensions, the rate is $0.03 up to and including 2,601,123 pixels, $0.0525 up to and including 4,624,220 pixels, and $0.1185 up to and including 8,294,400 pixels (3840\u00d72160). For example, 2 output images cost $0.06 at 1.5K, $0.105 at 2K or $0.237 at 4K."
 },
 {
  "id": "bytedance/seedream/v5/pro/edit",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_size",
    "default": "auto_2K",
    "values": [
     "auto_1K",
     "auto_1.5K",
     "auto_2K"
    ],
    "default_unknown": false,
    "area": {
     "min": 921600,
     "max": 4624220,
     "tiers": [
      {
       "most": 2359296,
       "key": "\"auto_1.5K\""
      },
      {
       "most": 4194304,
       "key": "\"auto_2K\""
      }
     ]
    }
   }
  ],
  "rates": {
   "\"auto_1K\"": 0.0675,
   "\"auto_1.5K\"": 0.0675,
   "\"auto_2K\"": 0.135
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 6
  },
  "seconds": null,
  "per_length": null,
  "extras": [
   {
    "what": "additional input image (per output)",
    "lists": [
     "image_urls"
    ],
    "singles": [],
    "usd": 0.0045,
    "per_output": true,
    "skip_first": true
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "You will be charged for both input and output images. The first input image is not charged, and every additional input image will cost $0.0045. Tentative pricing is $0.0675+ $(0.0045 x number of additional input images) per output image for images of total area less than or equal to 1536x1536 pixels. For output images with area in between 1536x1536 and 2048x2048 pixels, the price is $0.135 + $(0.0045 x number of additional input images) per image."
 },
 {
  "id": "bytedance/seedream/v5/pro/text-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_size",
    "default": "auto_2K",
    "values": [
     "auto_1K",
     "auto_1.5K",
     "auto_2K"
    ],
    "default_unknown": false,
    "area": {
     "min": 921600,
     "max": 4624220,
     "tiers": [
      {
       "most": 2359296,
       "key": "\"auto_1.5K\""
      },
      {
       "most": 4194304,
       "key": "\"auto_2K\""
      }
     ]
    }
   }
  ],
  "rates": {
   "\"auto_1K\"": 0.0675,
   "\"auto_1.5K\"": 0.0675,
   "\"auto_2K\"": 0.135
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 6
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Tentative pricing is $0.0675 per output image for an area up to and including 1536 \u00d7 1536 pixels, or $0.135 per output image for an area above 1536 \u00d7 1536 and up to 2048 \u00d7 2048 pixels. For example, 2 images at 1536 \u00d7 1536 would cost $0.135. Final pricing is not yet confirmed."
 },
 {
  "id": "bytedance/seedream/v5/pro/us/edit",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_size",
    "default": "auto_2K",
    "values": [
     "auto_1K",
     "auto_1.5K",
     "auto_2K"
    ],
    "default_unknown": false,
    "area": {
     "min": 921600,
     "max": 4624220,
     "tiers": [
      {
       "most": 2359296,
       "key": "\"auto_1.5K\""
      },
      {
       "most": 4194304,
       "key": "\"auto_2K\""
      }
     ]
    }
   }
  ],
  "rates": {
   "\"auto_1K\"": 0.0675,
   "\"auto_1.5K\"": 0.0675,
   "\"auto_2K\"": 0.135
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 6
  },
  "seconds": null,
  "per_length": null,
  "extras": [
   {
    "what": "additional input image (per output)",
    "lists": [
     "image_urls"
    ],
    "singles": [],
    "usd": 0.0045,
    "per_output": true,
    "skip_first": true
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "You will be charged for both input and output images. The first input image is not charged, and every additional input image will cost $0.0045. Tentative pricing is $0.0675+ $(0.0045 x number of additional input images) per output image for images of total area less than or equal to 1536x1536 pixels. For output images with area in between 1536x1536 and 2048x2048 pixels, the price is $0.135 + $(0.0045 x number of additional input images) per image."
 },
 {
  "id": "bytedance/seedream/v5/pro/us/text-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_size",
    "default": "auto_2K",
    "values": [
     "auto_1K",
     "auto_1.5K",
     "auto_2K"
    ],
    "default_unknown": false,
    "area": {
     "min": 921600,
     "max": 4624220,
     "tiers": [
      {
       "most": 2359296,
       "key": "\"auto_1.5K\""
      },
      {
       "most": 4194304,
       "key": "\"auto_2K\""
      }
     ]
    }
   }
  ],
  "rates": {
   "\"auto_1K\"": 0.0675,
   "\"auto_1.5K\"": 0.0675,
   "\"auto_2K\"": 0.135
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 6
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Pricing is $0.0675 per output image for an area up to and including 1536 \u00d7 1536 pixels, or $0.135 per output image for an area above 1536 \u00d7 1536 and up to 2048 \u00d7 2048 pixels. For example, 2 images at 1536 \u00d7 1536 would cost $0.135."
 },
 {
  "id": "cassetteai/music-generator",
  "unit": "minutes",
  "base": 0.02,
  "settings": [],
  "rates": {
   "": 0.0003333333
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 10,
   "max": 180,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0.0196666667,
  "refuse_when": [],
  "quote": "Your request will cost $0.02 per output minute. [Held at the output rounded up to whole minutes: per second, plus 59 seconds' worth once.]"
 },
 {
  "id": "elevenlabs/sound-effects/v3",
  "unit": "seconds",
  "base": 0.002,
  "settings": [],
  "rates": {
   "": 0.002
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration_seconds",
   "default": null,
   "min": 0.5,
   "max": 30,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.002 per second."
 },
 {
  "id": "fal-ai/elevenlabs/sound-effects/v2",
  "unit": "seconds",
  "base": 0.002,
  "settings": [],
  "rates": {
   "": 0.002
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration_seconds",
   "default": null,
   "min": 0.5,
   "max": 22,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.002 per second."
 },
 {
  "id": "fal-ai/kandinsky6-pro/image-to-video",
  "unit": "units",
  "base": 1.4,
  "settings": [
   {
    "field": "num_inference_steps",
    "default": 50,
    "values": [
     8,
     20,
     50
    ],
    "default_unknown": false
   },
   {
    "field": "upscale_factor",
    "default": null,
    "values": [
     2,
     2.25,
     4,
     null
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "8|2": 0.39,
   "8|2.25": 0.43,
   "8|4": 0.83,
   "8|null": 0.25,
   "20|2": 0.72,
   "20|2.25": 0.76,
   "20|4": 1.16,
   "20|null": 0.58,
   "50|2": 1.54,
   "50|2.25": 1.58,
   "50|4": 1.98,
   "50|null": 1.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "A 5-second 480p video costs $1.40 at the default 50 steps. 20 steps cost $0.58, 8 steps cost $0.25, and each step adds about $0.027. Upscaling (16:9) adds $0.14 for 2\u00d7, $0.18 for 1080p and $0.58 for 4\u00d7, so at 50 steps these cost $1.54, $1.58 and $1.98 (square output at 4\u00d7: $1.97). For example, 8 steps with 4\u00d7 upscaling costs about $0.82."
 },
 {
  "id": "fal-ai/kandinsky6-pro/text-to-video",
  "unit": "units",
  "base": 1.35,
  "settings": [
   {
    "field": "num_inference_steps",
    "default": 50,
    "values": [
     8,
     20,
     50
    ],
    "default_unknown": false
   },
   {
    "field": "upscale_factor",
    "default": null,
    "values": [
     2,
     2.25,
     4,
     null
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "8|2": 0.38,
   "8|2.25": 0.42,
   "8|4": 0.8,
   "8|null": 0.24,
   "20|2": 0.7,
   "20|2.25": 0.74,
   "20|4": 1.12,
   "20|null": 0.56,
   "50|2": 1.49,
   "50|2.25": 1.53,
   "50|4": 1.91,
   "50|null": 1.35
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "A 5-second 480p video costs $1.35 at the default 50 steps. 20 steps cost $0.56, 8 steps cost $0.24, and each step adds about $0.027. Upscaling (16:9) adds $0.14 for 2\u00d7, $0.18 for 1080p and $0.56 for 4\u00d7, so at 50 steps these cost $1.49, $1.53 and $1.91. For example, 8 steps with 4\u00d7 upscaling costs about $0.79."
 },
 {
  "id": "fal-ai/kling-video/o1/reference-to-video",
  "unit": "seconds",
  "base": 0.112,
  "settings": [],
  "rates": {
   "": 0.112
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 10,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.112 per second."
 },
 {
  "id": "fal-ai/kling-video/o1/standard/reference-to-video",
  "unit": "seconds",
  "base": 0.084,
  "settings": [],
  "rates": {
   "": 0.084
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 10,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.084 per second."
 },
 {
  "id": "fal-ai/kling-video/o3/4k/image-to-video",
  "unit": "seconds",
  "base": 0.42,
  "settings": [],
  "rates": {
   "": 0.42
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.42 regardless of whether audio is on or off. For example, a 5s video will cost $2.10."
 },
 {
  "id": "fal-ai/kling-video/o3/4k/reference-to-video",
  "unit": "seconds",
  "base": 0.42,
  "settings": [],
  "rates": {
   "": 0.42
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.42 regardless of whether audio is on or off. For example, a 5s video will cost $2.10."
 },
 {
  "id": "fal-ai/kling-video/o3/4k/text-to-video",
  "unit": "seconds",
  "base": 0.42,
  "settings": [],
  "rates": {
   "": 0.42
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.42 regardless of whether audio is on or off. For example, a 5s video will cost $2.10."
 },
 {
  "id": "fal-ai/kling-video/o3/4k/video-to-video/reference",
  "unit": "seconds",
  "base": 0.42,
  "settings": [],
  "rates": {
   "": 0.42
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "values": [],
    "or_absent": true,
    "why": "left out, the output follows the reference video's length, which is not read here"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.42 regardless of whether audio is on or off. For example, a 5s video will cost $2.10."
 },
 {
  "id": "fal-ai/kling-video/o3/pro/image-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [
   {
    "field": "generate_audio",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "false": 0.112,
   "true": 0.14
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.112 (audio off) or $0.14 (audio on). For example, a 5s video with audio on will cost $0.70"
 },
 {
  "id": "fal-ai/kling-video/o3/pro/reference-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [
   {
    "field": "generate_audio",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "false": 0.112,
   "true": 0.14
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.112 (audio off) or $0.14 (audio on). For example, a 5s video with audio on will cost $0.70"
 },
 {
  "id": "fal-ai/kling-video/o3/pro/text-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [
   {
    "field": "generate_audio",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "false": 0.112,
   "true": 0.14
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.112 (audio off) or $0.14 (audio on). For example, a 5s video with audio on will cost $0.70"
 },
 {
  "id": "fal-ai/kling-video/o3/pro/video-to-video/reference",
  "unit": "seconds",
  "base": 0.14,
  "settings": [],
  "rates": {
   "": 0.168
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "values": [],
    "or_absent": true,
    "why": "left out, the output follows the reference video's length, which is not read here"
   }
  ],
  "quote": "For every second of video you generated you will be charged $0.168 For example, a 5s video will cost $0.84."
 },
 {
  "id": "fal-ai/kling-video/o3/standard/image-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [
   {
    "field": "generate_audio",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "false": 0.084,
   "true": 0.112
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.084 (audio off) or $0.112 (audio on). For example, a 5s video with audio on will cost $0.56."
 },
 {
  "id": "fal-ai/kling-video/o3/standard/reference-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [
   {
    "field": "generate_audio",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "false": 0.084,
   "true": 0.112
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.084 (audio off) or $0.112 (audio on). For example, a 5s video with audio on will cost $0.56."
 },
 {
  "id": "fal-ai/kling-video/o3/standard/text-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [
   {
    "field": "generate_audio",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "false": 0.084,
   "true": 0.112
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.084 (audio off) or $0.112 (audio on). For example, a 5s video with audio on will cost $0.56"
 },
 {
  "id": "fal-ai/kling-video/o3/standard/video-to-video/reference",
  "unit": "seconds",
  "base": 0.14,
  "settings": [],
  "rates": {
   "": 0.126
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "values": [],
    "or_absent": true,
    "why": "left out, the output follows the reference video's length, which is not read here"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.126. For example, a 5s video will cost $0.63."
 },
 {
  "id": "fal-ai/kling-video/v2.6/pro/image-to-video",
  "unit": "seconds",
  "base": 0.07,
  "settings": [
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   },
   {
    "field": "voice_ids",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false|false": 0.07,
   "true|false": 0.14,
   "true|true": 0.168
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 5,
   "max": 10,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Videos generated without audio cost $0.07 per second. Videos with native audio cost $0.14 per second, and videos with native audio and voice control cost $0.168 per second. For example, a 5-second video with audio costs $0.70, while a 10-second video with audio and voice control costs $1.68"
 },
 {
  "id": "fal-ai/kling-video/v2.6/pro/text-to-video",
  "unit": "seconds",
  "base": 0.07,
  "settings": [
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "false": 0.07,
   "true": 0.14
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 5,
   "max": 10,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generated, you will be charged $0.07 (audio off) or $0.14 (audio on). For example, a 5s video with audio on will cost $0.70"
 },
 {
  "id": "fal-ai/kling-video/v3/4k/image-to-video",
  "unit": "seconds",
  "base": 0.42,
  "settings": [],
  "rates": {
   "": 0.42
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.42 regardless of whether audio is on or off. For example, a 5s video will cost $2.10."
 },
 {
  "id": "fal-ai/kling-video/v3/4k/text-to-video",
  "unit": "seconds",
  "base": 0.42,
  "settings": [],
  "rates": {
   "": 0.42
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generated, you will be charged $0.42 regardless of whether audio is on or off. For example, a 5s video will cost $2.10."
 },
 {
  "id": "fal-ai/kling-video/v3/turbo/pro/image-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [],
  "rates": {
   "": 0.14
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generate, you will be charged $0.14. For example, a 5s video will cost $0.70."
 },
 {
  "id": "fal-ai/kling-video/v3/turbo/pro/text-to-video",
  "unit": "seconds",
  "base": 0.14,
  "settings": [],
  "rates": {
   "": 0.14
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generate, you will be charged $0.14 . For example, a 5s video will cost $0.70."
 },
 {
  "id": "fal-ai/kling-video/v3/turbo/standard/image-to-video",
  "unit": "seconds",
  "base": 0.112,
  "settings": [],
  "rates": {
   "": 0.112
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generate, you will be charged $0.112. For example, a 5s video will cost $0.56"
 },
 {
  "id": "fal-ai/kling-video/v3/turbo/standard/text-to-video",
  "unit": "seconds",
  "base": 0.112,
  "settings": [],
  "rates": {
   "": 0.112
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 3,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "For every second of video you generate, you will be charged $0.112 . For example, a 5s video will cost $0.56."
 },
 {
  "id": "fal-ai/kling-video/video-to-audio",
  "unit": "videos",
  "base": 0.035,
  "settings": [],
  "rates": {
   "": 0.035
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your video request will cost $0.035 per video."
 },
 {
  "id": "fal-ai/longcat-video/distilled/image-to-video/480p",
  "unit": "seconds",
  "base": 0.005,
  "settings": [],
  "rates": {
   "": 0.0003333333
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 162,
   "min": 17,
   "max": 961,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.005 per generated second of video. Generated seconds are calculated at 15 frames per second."
 },
 {
  "id": "fal-ai/longcat-video/distilled/image-to-video/720p",
  "unit": "seconds",
  "base": 0.01,
  "settings": [],
  "rates": {
   "": 0.0003333333
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 162,
   "min": 17,
   "max": 961,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.01 per generated second of video. Generated seconds are calculated at 30 frames per second."
 },
 {
  "id": "fal-ai/longcat-video/distilled/text-to-video/480p",
  "unit": "seconds",
  "base": 0.005,
  "settings": [],
  "rates": {
   "": 0.0003333333
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 162,
   "min": 17,
   "max": 961,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.005 per generated second of video. Generated seconds are calculated at 15 frames per second."
 },
 {
  "id": "fal-ai/longcat-video/distilled/text-to-video/720p",
  "unit": "seconds",
  "base": 0.01,
  "settings": [],
  "rates": {
   "": 0.0003333333
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 162,
   "min": 17,
   "max": 961,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.01 per generated second of video. Generated seconds are calculated at 30 frames per second."
 },
 {
  "id": "fal-ai/longcat-video/image-to-video/480p",
  "unit": "seconds",
  "base": 0.025,
  "settings": [],
  "rates": {
   "": 0.0016666667
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 162,
   "min": 17,
   "max": 961,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.025 per generated second of video. Generated seconds are calculated at 15 frames per second."
 },
 {
  "id": "fal-ai/longcat-video/image-to-video/720p",
  "unit": "seconds",
  "base": 0.04,
  "settings": [],
  "rates": {
   "": 0.0013333333
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 162,
   "min": 17,
   "max": 961,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.04 per generated second of video. Generated seconds are calculated at 30 frames per second."
 },
 {
  "id": "fal-ai/longcat-video/text-to-video/480p",
  "unit": "seconds",
  "base": 0.025,
  "settings": [],
  "rates": {
   "": 0.0016666667
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 162,
   "min": 17,
   "max": 961,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.025 per generated second of video. Generated seconds are calculated at 15 frames per second."
 },
 {
  "id": "fal-ai/longcat-video/text-to-video/720p",
  "unit": "seconds",
  "base": 0.04,
  "settings": [],
  "rates": {
   "": 0.0013333333
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 162,
   "min": 17,
   "max": 961,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.04 per generated second of video. Generated seconds are calculated at 30 frames per second."
 },
 {
  "id": "fal-ai/ltx-2.3/image-to-video",
  "unit": "seconds",
  "base": 0.08,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"1080p\"": 0.08,
   "\"1440p\"": 0.16,
   "\"2160p\"": 0.32
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 6,
   "max": 10,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.08 per second for 1080p, $0.16 per second for 1440p or $0.32 per second for 2160p."
 },
 {
  "id": "fal-ai/ltx-2.3/image-to-video/fast",
  "unit": "seconds",
  "base": 0.06,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"1080p\"": 0.06,
   "\"1440p\"": 0.12,
   "\"2160p\"": 0.24
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 6,
   "max": 20,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.06 per second for 1080p, $0.12 per second for 1440p or $0.24 per second for 2160p."
 },
 {
  "id": "fal-ai/ltx-2.3/text-to-video",
  "unit": "seconds",
  "base": 0.08,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"1080p\"": 0.08,
   "\"1440p\"": 0.16,
   "\"2160p\"": 0.32
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 6,
   "max": 10,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.08 per second for 1080p, $0.16 per second for 1440p or $0.32 per second for 2160p."
 },
 {
  "id": "fal-ai/ltx-2.3/text-to-video/fast",
  "unit": "seconds",
  "base": 0.06,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"1080p\"": 0.06,
   "\"1440p\"": 0.12,
   "\"2160p\"": 0.24
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 6,
   "max": 20,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.06 per second for 1080p, $0.12 per second for 1440p or $0.24 per second for 2160p."
 },
 {
  "id": "fal-ai/ltx-video",
  "unit": "videos",
  "base": 0.02,
  "settings": [],
  "rates": {
   "": 0.02
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence on the page) endpointBilling price 0.02 per videos"
 },
 {
  "id": "fal-ai/ltx-video/image-to-video",
  "unit": "videos",
  "base": 0.02,
  "settings": [],
  "rates": {
   "": 0.02
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence on the page) endpointBilling price 0.02 per videos"
 },
 {
  "id": "fal-ai/ltx-video-13b-distilled/image-to-video",
  "unit": "units",
  "base": 0.04,
  "settings": [
   {
    "field": "enable_detail_pass",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "false": 0.0016666667,
   "true": 0.0033333334
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 121,
   "min": 9,
   "max": 1441,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.04 per second of generated video (at 24 fps), and $0.08 per second if the detail pass is enabled."
 },
 {
  "id": "fal-ai/ltxv-13b-098-distilled",
  "unit": "seconds",
  "base": 0.02,
  "settings": [
   {
    "field": "enable_detail_pass",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "false": 0.0008333333,
   "true": 0.0016666667
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 121,
   "min": 9,
   "max": 1441,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.02 per second, billed at 24 frames per second. For $1 you can generate 50 seconds of video. Enabling `detail_pass` will double the billed seconds."
 },
 {
  "id": "fal-ai/ltxv-13b-098-distilled/extend",
  "unit": "seconds",
  "base": 0.02,
  "settings": [
   {
    "field": "enable_detail_pass",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "false": 0.0008333333,
   "true": 0.0016666667
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 121,
   "min": 9,
   "max": 1441,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.02 per second, billed at 24 frames per second. For $1 you can generate 50 seconds of video. Enabling `detail_pass` will double the billed seconds."
 },
 {
  "id": "fal-ai/ltxv-13b-098-distilled/image-to-video",
  "unit": "seconds",
  "base": 0.02,
  "settings": [
   {
    "field": "enable_detail_pass",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "false": 0.0008333333,
   "true": 0.0016666667
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 121,
   "min": 9,
   "max": 1441,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.02 per second, billed at 24 frames per second. For $1 you can generate 50 seconds of video. Enabling `detail_pass` will double the billed seconds."
 },
 {
  "id": "fal-ai/ltxv-13b-098-distilled/multiconditioning",
  "unit": "seconds",
  "base": 0.02,
  "settings": [
   {
    "field": "enable_detail_pass",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "false": 0.0008333333,
   "true": 0.0016666667
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 121,
   "min": 9,
   "max": 1441,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.02 per second, billed at 24 frames per second. For $1 you can generate 50 seconds of video. Enabling `detail_pass` will double the billed seconds."
 },
 {
  "id": "fal-ai/minimax/hailuo-02/pro/image-to-video",
  "unit": "seconds",
  "base": 0.08,
  "settings": [],
  "rates": {
   "": 0.08
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 6,
   "max": 6,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For each second of video generated, it will cost $0.08/sec. A single 6 second video will cost $0.48/video."
 },
 {
  "id": "fal-ai/minimax/hailuo-02/pro/text-to-video",
  "unit": "seconds",
  "base": 0.08,
  "settings": [],
  "rates": {
   "": 0.08
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 6,
   "max": 6,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For each second of video generated, it will cost $0.08/sec. A single 6 second video will cost $0.48/video."
 },
 {
  "id": "fal-ai/minimax/hailuo-02/standard/image-to-video",
  "unit": "seconds",
  "base": 0.045,
  "settings": [
   {
    "field": "resolution",
    "default": "768P",
    "values": [
     "768P"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"768P\"": 0.045
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "6",
   "min": 6,
   "max": 10,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For each second of video generated at 768P, it will cost $0.045/sec. For each second of video generated at 512P, it will cost roughly $0.017/sec. A single 6 second 768p video will cost $0.27/video. [512P is priced only \"roughly\" on the page and is refused.]"
 },
 {
  "id": "fal-ai/minimax/hailuo-2.3-fast/pro/image-to-video",
  "unit": "videos",
  "base": 0.33,
  "settings": [],
  "rates": {
   "": 0.33
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence on the page) endpointBilling price 0.33 per videos"
 },
 {
  "id": "fal-ai/minimax/hailuo-2.3-fast/standard/image-to-video",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "\"6\"": 0.19,
   "\"10\"": 0.32
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "6"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.19 per 6 second video generation, and $0.32 per 10 second video generation."
 },
 {
  "id": "fal-ai/minimax/hailuo-2.3/pro/image-to-video",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.49
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.49 per video generation."
 },
 {
  "id": "fal-ai/minimax/hailuo-2.3/pro/text-to-video",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.49
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.49 per video generation."
 },
 {
  "id": "fal-ai/minimax/hailuo-2.3/standard/image-to-video",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "\"6\"": 0.28,
   "\"10\"": 0.56
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "6"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.28 per 6 second video generation, and $0.56 per 10 second video generation."
 },
 {
  "id": "fal-ai/minimax/hailuo-2.3/standard/text-to-video",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "\"6\"": 0.28,
   "\"10\"": 0.56
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "6"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.28 per 6 second video generation, and $0.56 per 10 second video generation."
 },
 {
  "id": "fal-ai/minimax/video-01",
  "unit": "videos",
  "base": 0.5,
  "settings": [],
  "rates": {
   "": 0.5
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence on the page) endpointBilling price 0.5 per videos"
 },
 {
  "id": "fal-ai/minimax/video-01-director",
  "unit": "videos",
  "base": 0.5,
  "settings": [],
  "rates": {
   "": 0.5
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence on the page) endpointBilling price 0.5 per videos"
 },
 {
  "id": "fal-ai/minimax/video-01-director/image-to-video",
  "unit": "videos",
  "base": 0.5,
  "settings": [],
  "rates": {
   "": 0.5
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence on the page) endpointBilling price 0.5 per videos"
 },
 {
  "id": "fal-ai/minimax/video-01-live",
  "unit": "videos",
  "base": 0.5,
  "settings": [],
  "rates": {
   "": 0.5
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence on the page) endpointBilling price 0.5 per videos"
 },
 {
  "id": "fal-ai/minimax/video-01-live/image-to-video",
  "unit": "videos",
  "base": 0.5,
  "settings": [],
  "rates": {
   "": 0.5
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence on the page) endpointBilling price 0.5 per videos"
 },
 {
  "id": "fal-ai/minimax/video-01-subject-reference",
  "unit": "videos",
  "base": 0.5,
  "settings": [],
  "rates": {
   "": 0.5
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence on the page) endpointBilling price 0.5 per videos"
 },
 {
  "id": "fal-ai/minimax/video-01/image-to-video",
  "unit": "videos",
  "base": 0.5,
  "settings": [],
  "rates": {
   "": 0.5
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence on the page) endpointBilling price 0.5 per videos"
 },
 {
  "id": "fal-ai/minimax/voice-clone",
  "unit": "units",
  "base": 1.5,
  "settings": [],
  "rates": {
   "": 1.8
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Each voice clone request will cost $1.5, with preview inputs costing $0.3 per 1000 characters."
 },
 {
  "id": "fal-ai/motion-to-code/glsl",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.3
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 1,
   "max": 15,
   "least": 5,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "video_url",
    "present": true,
    "why": "with a video the length is the input video length ($0.20/s), which the JSON cannot tell"
   }
  ],
  "quote": "Your request will cost $0.30 per second of animation when MiniMax H3 Max animates your prompt or image first, or $0.20 per second from your own video, with a 5-second minimum: a 6-second loop from a prompt costs $1.80, a 10-second clip rebuilt from your video $2.00."
 },
 {
  "id": "fal-ai/motion-to-code/gsap",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.3
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 1,
   "max": 15,
   "least": 5,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "video_url",
    "present": true,
    "why": "with a video the length is the input video length ($0.20/s), which the JSON cannot tell"
   }
  ],
  "quote": "Your request will cost $0.30 per second of animation when MiniMax H3 Max animates your prompt or image first, or $0.20 per second from your own video, with a 5-second minimum: a 6-second loop from a prompt costs $1.80, a 10-second clip rebuilt from your video $2.00."
 },
 {
  "id": "fal-ai/ovi",
  "unit": "videos",
  "base": 0.2,
  "settings": [],
  "rates": {
   "": 0.2
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence on the page) endpointBilling price 0.2 per videos"
 },
 {
  "id": "fal-ai/ovi/image-to-video",
  "unit": "videos",
  "base": 0.2,
  "settings": [],
  "rates": {
   "": 0.2
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence on the page) endpointBilling price 0.2 per videos"
 },
 {
  "id": "fal-ai/phota",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "1K",
    "values": [
     "1K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"1K\"": 0.09,
   "\"4K\"": 0.18
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 4
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.09 per 1K image and $0.18 per 4K image. Each 1K image costs 1 unit, and each 4K generation costs 2 units, with each unit costing $0.09."
 },
 {
  "id": "fal-ai/phota/edit",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "1K",
    "values": [
     "1K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"1K\"": 0.09,
   "\"4K\"": 0.18
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 4
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.09 per 1K image and $0.18 per 4K image. Each 1K image costs 1 unit, and each 4K image charges 2 units, with each unit costing $0.09."
 },
 {
  "id": "fal-ai/pixverse/c1/image-to-video",
  "unit": "seconds",
  "base": 0.005,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|false": 0.03,
   "\"360p\"|true": 0.04,
   "\"540p\"|false": 0.04,
   "\"540p\"|true": 0.05,
   "\"720p\"|false": 0.05,
   "\"720p\"|true": 0.065,
   "\"1080p\"|false": 0.095,
   "\"1080p\"|true": 0.12
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. Rates without audio / with audio are 360p: $0.030 / $0.040; 540p: $0.040 / $0.050; 720p: $0.050 / $0.065; 1080p: $0.095 / $0.120. For example, a 5-second video at 720p costs $0.250 without audio or $0.325 with audio."
 },
 {
  "id": "fal-ai/pixverse/c1/reference-to-video",
  "unit": "seconds",
  "base": 0.005,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|false": 0.03,
   "\"360p\"|true": 0.04,
   "\"540p\"|false": 0.04,
   "\"540p\"|true": 0.05,
   "\"720p\"|false": 0.05,
   "\"720p\"|true": 0.065,
   "\"1080p\"|false": 0.095,
   "\"1080p\"|true": 0.12
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. Rates without audio / with audio are 360p: $0.030 / $0.040; 540p: $0.040 / $0.050; 720p: $0.050 / $0.065; 1080p: $0.095 / $0.120. For example, a 5-second video at 720p costs $0.250 without audio or $0.325 with audio."
 },
 {
  "id": "fal-ai/pixverse/c1/text-to-video",
  "unit": "seconds",
  "base": 0.005,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|false": 0.03,
   "\"360p\"|true": 0.04,
   "\"540p\"|false": 0.04,
   "\"540p\"|true": 0.05,
   "\"720p\"|false": 0.05,
   "\"720p\"|true": 0.065,
   "\"1080p\"|false": 0.095,
   "\"1080p\"|true": 0.12
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. Rates without audio / with audio are 360p: $0.030 / $0.040; 540p: $0.040 / $0.050; 720p: $0.050 / $0.065; 1080p: $0.095 / $0.120. For example, a 5-second video at 720p costs $0.250 without audio or $0.325 with audio."
 },
 {
  "id": "fal-ai/pixverse/c1/transition",
  "unit": "seconds",
  "base": 0.005,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|false": 0.03,
   "\"360p\"|true": 0.04,
   "\"540p\"|false": 0.04,
   "\"540p\"|true": 0.05,
   "\"720p\"|false": 0.05,
   "\"720p\"|true": 0.065,
   "\"1080p\"|false": 0.095,
   "\"1080p\"|true": 0.12
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. Rates without audio / with audio are 360p: $0.030 / $0.040; 540p: $0.040 / $0.050; 720p: $0.050 / $0.065; 1080p: $0.095 / $0.120. For example, a 5-second video at 720p costs $0.250 without audio or $0.325 with audio."
 },
 {
  "id": "fal-ai/pixverse/v3.5/effects",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"360p\"|\"8\"": 0.3,
   "\"540p\"|\"5\"": 0.15,
   "\"540p\"|\"8\"": 0.3,
   "\"720p\"|\"5\"": 0.2,
   "\"720p\"|\"8\"": 0.4,
   "\"1080p\"|\"5\"": 0.4,
   "\"1080p\"|\"8\"": 0.8
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p. [billingMessage: The prices are doubled for 8-second durations.]"
 },
 {
  "id": "fal-ai/pixverse/v3.5/image-to-video",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"540p\"|\"5\"": 0.15,
   "\"720p\"|\"5\"": 0.2,
   "\"1080p\"|\"5\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v3.5/image-to-video/fast",
  "unit": "video segments",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.3,
   "\"540p\"": 0.3,
   "\"720p\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.30 for 360p and 540p, $0.40 for 720p and $0.80 for 1080p. For $1 you can generate 3 five-second clips at 360p/540p, 2 at 720p or 1 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v3.5/text-to-video",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"540p\"|\"5\"": 0.15,
   "\"720p\"|\"5\"": 0.2,
   "\"1080p\"|\"5\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v3.5/text-to-video/fast",
  "unit": "video segments",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.3,
   "\"540p\"": 0.3,
   "\"720p\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.30 for 360p and 540p, $0.40 for 720p and $0.80 for 1080p. For $1 you can generate 3 five-second clips at 360p/540p, 2 at 720p or 1 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v3.5/transition",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"360p\"|\"8\"": 0.3,
   "\"540p\"|\"5\"": 0.15,
   "\"540p\"|\"8\"": 0.3,
   "\"720p\"|\"5\"": 0.2,
   "\"720p\"|\"8\"": 0.4,
   "\"1080p\"|\"5\"": 0.4,
   "\"1080p\"|\"8\"": 0.8
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p. [billingMessage: The prices are doubled for 8-second durations.]"
 },
 {
  "id": "fal-ai/pixverse/v4.5/effects",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"360p\"|\"8\"": 0.3,
   "\"540p\"|\"5\"": 0.15,
   "\"540p\"|\"8\"": 0.3,
   "\"720p\"|\"5\"": 0.2,
   "\"720p\"|\"8\"": 0.4,
   "\"1080p\"|\"5\"": 0.4,
   "\"1080p\"|\"8\"": 0.8
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p. [billingMessage: The prices are doubled for 8-second durations.]"
 },
 {
  "id": "fal-ai/pixverse/v4.5/image-to-video",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"540p\"|\"5\"": 0.15,
   "\"720p\"|\"5\"": 0.2,
   "\"1080p\"|\"5\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v4.5/image-to-video/fast",
  "unit": "video segments",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.3,
   "\"540p\"": 0.3,
   "\"720p\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.30 for 360p and 540p, $0.40 for 720p and $0.80 for 1080p. For $1 you can generate 3 five-second clips at 360p/540p, 2 at 720p or 1 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v4.5/text-to-video",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"540p\"|\"5\"": 0.15,
   "\"720p\"|\"5\"": 0.2,
   "\"1080p\"|\"5\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v4.5/text-to-video/fast",
  "unit": "video segments",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.3,
   "\"540p\"": 0.3,
   "\"720p\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.30 for 360p and 540p, $0.40 for 720p and $0.80 for 1080p. For $1 you can generate 3 five-second clips at 360p/540p, 2 at 720p or 1 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v4.5/transition",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"360p\"|\"8\"": 0.3,
   "\"540p\"|\"5\"": 0.15,
   "\"540p\"|\"8\"": 0.3,
   "\"720p\"|\"5\"": 0.2,
   "\"720p\"|\"8\"": 0.4,
   "\"1080p\"|\"5\"": 0.4,
   "\"1080p\"|\"8\"": 0.8
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p. [billingMessage: The prices are doubled for 8-second durations.]"
 },
 {
  "id": "fal-ai/pixverse/v4/effects",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"360p\"|\"8\"": 0.3,
   "\"540p\"|\"5\"": 0.15,
   "\"540p\"|\"8\"": 0.3,
   "\"720p\"|\"5\"": 0.2,
   "\"720p\"|\"8\"": 0.4,
   "\"1080p\"|\"5\"": 0.4,
   "\"1080p\"|\"8\"": 0.8
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p. [billingMessage: The prices are doubled for 8-second durations.]"
 },
 {
  "id": "fal-ai/pixverse/v4/image-to-video",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"540p\"|\"5\"": 0.15,
   "\"720p\"|\"5\"": 0.2,
   "\"1080p\"|\"5\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v4/image-to-video/fast",
  "unit": "video segments",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.3,
   "\"540p\"": 0.3,
   "\"720p\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.30 for 360p and 540p, $0.40 for 720p and $0.80 for 1080p. For $1 you can generate 3 five-second clips at 360p/540p, 2 at 720p or 1 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v4/text-to-video",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"540p\"|\"5\"": 0.15,
   "\"720p\"|\"5\"": 0.2,
   "\"1080p\"|\"5\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v4/text-to-video/fast",
  "unit": "video segments",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.3,
   "\"540p\"": 0.3,
   "\"720p\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.30 for 360p and 540p, $0.40 for 720p and $0.80 for 1080p. For $1 you can generate 3 five-second clips at 360p/540p, 2 at 720p or 1 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v5.5/effects",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.2,
   "\"360p\"|\"8\"": 0.4,
   "\"360p\"|\"10\"": 0.44,
   "\"540p\"|\"5\"": 0.2,
   "\"540p\"|\"8\"": 0.4,
   "\"540p\"|\"10\"": 0.44,
   "\"720p\"|\"5\"": 0.267,
   "\"720p\"|\"8\"": 0.533,
   "\"720p\"|\"10\"": 0.587,
   "\"1080p\"|\"5\"": 0.533,
   "\"1080p\"|\"8\"": 1.067
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.20 for 360p and 540p, $0.267 for 720p and $0.533 for 1080p for a 5-second video. 8-second videos cost $0.40, $0.533 and $1.067. 10-second videos cost $0.44 at 360p and 540p and $0.587 at 720p. A 5-second video at 360p costs $0.20."
 },
 {
  "id": "fal-ai/pixverse/v5.5/image-to-video",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     true,
     false
    ],
    "default_unknown": false
   },
   {
    "field": "generate_multi_clip_switch",
    "default": false,
    "values": [
     true,
     false
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|true|true|\"5\"": 0.378,
   "\"360p\"|true|true|\"8\"": 0.578,
   "\"360p\"|true|true|\"10\"": 0.618,
   "\"360p\"|true|false|\"5\"": 0.244,
   "\"360p\"|true|false|\"8\"": 0.444,
   "\"360p\"|true|false|\"10\"": 0.484,
   "\"360p\"|false|true|\"5\"": 0.333,
   "\"360p\"|false|true|\"8\"": 0.533,
   "\"360p\"|false|true|\"10\"": 0.573,
   "\"360p\"|false|false|\"5\"": 0.2,
   "\"360p\"|false|false|\"8\"": 0.4,
   "\"360p\"|false|false|\"10\"": 0.44,
   "\"540p\"|true|true|\"5\"": 0.378,
   "\"540p\"|true|true|\"8\"": 0.578,
   "\"540p\"|true|true|\"10\"": 0.618,
   "\"540p\"|true|false|\"5\"": 0.244,
   "\"540p\"|true|false|\"8\"": 0.444,
   "\"540p\"|true|false|\"10\"": 0.484,
   "\"540p\"|false|true|\"5\"": 0.333,
   "\"540p\"|false|true|\"8\"": 0.533,
   "\"540p\"|false|true|\"10\"": 0.573,
   "\"540p\"|false|false|\"5\"": 0.2,
   "\"540p\"|false|false|\"8\"": 0.4,
   "\"540p\"|false|false|\"10\"": 0.44,
   "\"720p\"|true|true|\"5\"": 0.445,
   "\"720p\"|true|true|\"8\"": 0.711,
   "\"720p\"|true|true|\"10\"": 0.765,
   "\"720p\"|true|false|\"5\"": 0.311,
   "\"720p\"|true|false|\"8\"": 0.577,
   "\"720p\"|true|false|\"10\"": 0.631,
   "\"720p\"|false|true|\"5\"": 0.4,
   "\"720p\"|false|true|\"8\"": 0.666,
   "\"720p\"|false|true|\"10\"": 0.72,
   "\"720p\"|false|false|\"5\"": 0.267,
   "\"720p\"|false|false|\"8\"": 0.533,
   "\"720p\"|false|false|\"10\"": 0.587,
   "\"1080p\"|true|true|\"5\"": 0.711,
   "\"1080p\"|true|true|\"8\"": 1.245,
   "\"1080p\"|true|false|\"5\"": 0.577,
   "\"1080p\"|true|false|\"8\"": 1.111,
   "\"1080p\"|false|true|\"5\"": 0.666,
   "\"1080p\"|false|true|\"8\"": 1.2,
   "\"1080p\"|false|false|\"5\"": 0.533,
   "\"1080p\"|false|false|\"8\"": 1.067
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.20 for 360p and 540p, $0.267 for 720p and $0.533 for 1080p for a 5-second single clip without audio. 8-second videos cost $0.40, $0.533 and $1.067. 10-second videos cost $0.44 and $0.587, and 1080p supports up to 8 seconds. Audio adds $0.044, multi-clip adds $0.133, and both together add $0.178. A 5-second video at 360p costs $0.20."
 },
 {
  "id": "fal-ai/pixverse/v5.5/text-to-video",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     true,
     false
    ],
    "default_unknown": false
   },
   {
    "field": "generate_multi_clip_switch",
    "default": false,
    "values": [
     true,
     false
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|true|true|\"5\"": 0.378,
   "\"360p\"|true|true|\"8\"": 0.578,
   "\"360p\"|true|true|\"10\"": 0.618,
   "\"360p\"|true|false|\"5\"": 0.244,
   "\"360p\"|true|false|\"8\"": 0.444,
   "\"360p\"|true|false|\"10\"": 0.484,
   "\"360p\"|false|true|\"5\"": 0.333,
   "\"360p\"|false|true|\"8\"": 0.533,
   "\"360p\"|false|true|\"10\"": 0.573,
   "\"360p\"|false|false|\"5\"": 0.2,
   "\"360p\"|false|false|\"8\"": 0.4,
   "\"360p\"|false|false|\"10\"": 0.44,
   "\"540p\"|true|true|\"5\"": 0.378,
   "\"540p\"|true|true|\"8\"": 0.578,
   "\"540p\"|true|true|\"10\"": 0.618,
   "\"540p\"|true|false|\"5\"": 0.244,
   "\"540p\"|true|false|\"8\"": 0.444,
   "\"540p\"|true|false|\"10\"": 0.484,
   "\"540p\"|false|true|\"5\"": 0.333,
   "\"540p\"|false|true|\"8\"": 0.533,
   "\"540p\"|false|true|\"10\"": 0.573,
   "\"540p\"|false|false|\"5\"": 0.2,
   "\"540p\"|false|false|\"8\"": 0.4,
   "\"540p\"|false|false|\"10\"": 0.44,
   "\"720p\"|true|true|\"5\"": 0.445,
   "\"720p\"|true|true|\"8\"": 0.711,
   "\"720p\"|true|true|\"10\"": 0.765,
   "\"720p\"|true|false|\"5\"": 0.311,
   "\"720p\"|true|false|\"8\"": 0.577,
   "\"720p\"|true|false|\"10\"": 0.631,
   "\"720p\"|false|true|\"5\"": 0.4,
   "\"720p\"|false|true|\"8\"": 0.666,
   "\"720p\"|false|true|\"10\"": 0.72,
   "\"720p\"|false|false|\"5\"": 0.267,
   "\"720p\"|false|false|\"8\"": 0.533,
   "\"720p\"|false|false|\"10\"": 0.587,
   "\"1080p\"|true|true|\"5\"": 0.711,
   "\"1080p\"|true|true|\"8\"": 1.245,
   "\"1080p\"|true|false|\"5\"": 0.577,
   "\"1080p\"|true|false|\"8\"": 1.111,
   "\"1080p\"|false|true|\"5\"": 0.666,
   "\"1080p\"|false|true|\"8\"": 1.2,
   "\"1080p\"|false|false|\"5\"": 0.533,
   "\"1080p\"|false|false|\"8\"": 1.067
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.20 for 360p and 540p, $0.267 for 720p and $0.533 for 1080p for a 5-second single clip without audio. 8-second videos cost $0.40, $0.533 and $1.067. 10-second videos cost $0.44 and $0.587, and 1080p supports up to 8 seconds. Audio adds $0.044, multi-clip adds $0.133, and both together add $0.178. A 5-second video at 360p costs $0.20."
 },
 {
  "id": "fal-ai/pixverse/v5.5/transition",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     true,
     false
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|true|\"5\"": 0.244,
   "\"360p\"|true|\"8\"": 0.444,
   "\"360p\"|true|\"10\"": 0.484,
   "\"360p\"|false|\"5\"": 0.2,
   "\"360p\"|false|\"8\"": 0.4,
   "\"360p\"|false|\"10\"": 0.44,
   "\"540p\"|true|\"5\"": 0.244,
   "\"540p\"|true|\"8\"": 0.444,
   "\"540p\"|true|\"10\"": 0.484,
   "\"540p\"|false|\"5\"": 0.2,
   "\"540p\"|false|\"8\"": 0.4,
   "\"540p\"|false|\"10\"": 0.44,
   "\"720p\"|true|\"5\"": 0.311,
   "\"720p\"|true|\"8\"": 0.577,
   "\"720p\"|true|\"10\"": 0.631,
   "\"720p\"|false|\"5\"": 0.267,
   "\"720p\"|false|\"8\"": 0.533,
   "\"720p\"|false|\"10\"": 0.587,
   "\"1080p\"|true|\"5\"": 0.577,
   "\"1080p\"|true|\"8\"": 1.111,
   "\"1080p\"|false|\"5\"": 0.533,
   "\"1080p\"|false|\"8\"": 1.067
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.20 for 360p and 540p, $0.267 for 720p and $0.533 for 1080p for a 5-second video without audio. 8-second videos cost $0.40, $0.533 and $1.067. 10-second videos cost $0.44 and $0.587, and 1080p supports up to 8 seconds. Audio adds $0.044. A 5-second video at 360p costs $0.20."
 },
 {
  "id": "fal-ai/pixverse/v5.6/image-to-video",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     true,
     false
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|true|\"5\"": 0.356,
   "\"360p\"|true|\"8\"": 0.511,
   "\"360p\"|true|\"10\"": 0.542,
   "\"360p\"|false|\"5\"": 0.156,
   "\"360p\"|false|\"8\"": 0.311,
   "\"360p\"|false|\"10\"": 0.342,
   "\"540p\"|true|\"5\"": 0.356,
   "\"540p\"|true|\"8\"": 0.511,
   "\"540p\"|true|\"10\"": 0.542,
   "\"540p\"|false|\"5\"": 0.156,
   "\"540p\"|false|\"8\"": 0.311,
   "\"540p\"|false|\"10\"": 0.342,
   "\"720p\"|true|\"5\"": 0.4,
   "\"720p\"|true|\"8\"": 0.6,
   "\"720p\"|true|\"10\"": 0.64,
   "\"720p\"|false|\"5\"": 0.2,
   "\"720p\"|false|\"8\"": 0.4,
   "\"720p\"|false|\"10\"": 0.44,
   "\"1080p\"|true|\"5\"": 0.533,
   "\"1080p\"|true|\"8\"": 0.867,
   "\"1080p\"|false|\"5\"": 0.333,
   "\"1080p\"|false|\"8\"": 0.667
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.156 for 360p and 540p, $0.20 for 720p and $0.333 for 1080p for a 5-second video without audio. 8-second videos cost $0.311, $0.40 and $0.667. 10-second videos cost $0.342 and $0.44, and 1080p supports up to 8 seconds. Audio adds $0.20. A 5-second video at 360p costs $0.156."
 },
 {
  "id": "fal-ai/pixverse/v5.6/text-to-video",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     true,
     false
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|true|\"5\"": 0.356,
   "\"360p\"|true|\"8\"": 0.511,
   "\"360p\"|true|\"10\"": 0.542,
   "\"360p\"|false|\"5\"": 0.156,
   "\"360p\"|false|\"8\"": 0.311,
   "\"360p\"|false|\"10\"": 0.342,
   "\"540p\"|true|\"5\"": 0.356,
   "\"540p\"|true|\"8\"": 0.511,
   "\"540p\"|true|\"10\"": 0.542,
   "\"540p\"|false|\"5\"": 0.156,
   "\"540p\"|false|\"8\"": 0.311,
   "\"540p\"|false|\"10\"": 0.342,
   "\"720p\"|true|\"5\"": 0.4,
   "\"720p\"|true|\"8\"": 0.6,
   "\"720p\"|true|\"10\"": 0.64,
   "\"720p\"|false|\"5\"": 0.2,
   "\"720p\"|false|\"8\"": 0.4,
   "\"720p\"|false|\"10\"": 0.44,
   "\"1080p\"|true|\"5\"": 0.533,
   "\"1080p\"|true|\"8\"": 0.867,
   "\"1080p\"|false|\"5\"": 0.333,
   "\"1080p\"|false|\"8\"": 0.667
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.156 for 360p and 540p, $0.20 for 720p and $0.333 for 1080p for a 5-second video without audio. 8-second videos cost $0.311, $0.40 and $0.667. 10-second videos cost $0.342 and $0.44, and 1080p supports up to 8 seconds. Audio adds $0.20. A 5-second video at 360p costs $0.156."
 },
 {
  "id": "fal-ai/pixverse/v5.6/transition",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     true,
     false
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|true|\"5\"": 0.356,
   "\"360p\"|true|\"8\"": 0.511,
   "\"360p\"|true|\"10\"": 0.542,
   "\"360p\"|false|\"5\"": 0.156,
   "\"360p\"|false|\"8\"": 0.311,
   "\"360p\"|false|\"10\"": 0.342,
   "\"540p\"|true|\"5\"": 0.356,
   "\"540p\"|true|\"8\"": 0.511,
   "\"540p\"|true|\"10\"": 0.542,
   "\"540p\"|false|\"5\"": 0.156,
   "\"540p\"|false|\"8\"": 0.311,
   "\"540p\"|false|\"10\"": 0.342,
   "\"720p\"|true|\"5\"": 0.4,
   "\"720p\"|true|\"8\"": 0.6,
   "\"720p\"|true|\"10\"": 0.64,
   "\"720p\"|false|\"5\"": 0.2,
   "\"720p\"|false|\"8\"": 0.4,
   "\"720p\"|false|\"10\"": 0.44,
   "\"1080p\"|true|\"5\"": 0.533,
   "\"1080p\"|true|\"8\"": 0.867,
   "\"1080p\"|false|\"5\"": 0.333,
   "\"1080p\"|false|\"8\"": 0.667
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.156 for 360p and 540p, $0.20 for 720p and $0.333 for 1080p for a 5-second video without audio. 8-second videos cost $0.311, $0.40 and $0.667. 10-second videos cost $0.342 and $0.44, and 1080p supports up to 8 seconds. Audio adds $0.20. A 5-second video at 360p costs $0.156"
 },
 {
  "id": "fal-ai/pixverse/v5/effects",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"360p\"|\"8\"": 0.3,
   "\"540p\"|\"5\"": 0.15,
   "\"540p\"|\"8\"": 0.3,
   "\"720p\"|\"5\"": 0.2,
   "\"720p\"|\"8\"": 0.4,
   "\"1080p\"|\"5\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For 8s video it will cost $0.30 for 360p and 540p and $0.40 for 720p; 1080p is not available at 8s. For $1 you can generate 6 5s clips at 360p/540p, 5 at 720p or 2 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v5/image-to-video",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"540p\"|\"5\"": 0.15,
   "\"720p\"|\"5\"": 0.2,
   "\"1080p\"|\"5\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v5/text-to-video",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"540p\"|\"5\"": 0.15,
   "\"720p\"|\"5\"": 0.2,
   "\"1080p\"|\"5\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v5/transition",
  "unit": "video segments",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|\"5\"": 0.15,
   "\"540p\"|\"5\"": 0.15,
   "\"720p\"|\"5\"": 0.2,
   "\"1080p\"|\"5\"": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 360p and 540p, $0.20 for 720p and $0.40 for 1080p. For $1 you can generate 6 clips at 360p/540p, 5 at 720p or 2 at 1080p."
 },
 {
  "id": "fal-ai/pixverse/v6/extend",
  "unit": "seconds",
  "base": 0.005,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|false": 0.025,
   "\"360p\"|true": 0.035,
   "\"540p\"|false": 0.035,
   "\"540p\"|true": 0.045,
   "\"720p\"|false": 0.045,
   "\"720p\"|true": 0.06,
   "\"1080p\"|false": 0.09,
   "\"1080p\"|true": 0.115
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. Rates without audio / with audio are 360p: $0.025 / $0.035; 540p: $0.035 / $0.045; 720p: $0.045 / $0.060; 1080p: $0.090 / $0.115. For example, a 5-second video at 720p costs $0.225 without audio or $0.300 with audio."
 },
 {
  "id": "fal-ai/pixverse/v6/image-to-video",
  "unit": "seconds",
  "base": 0.005,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|false": 0.025,
   "\"360p\"|true": 0.035,
   "\"540p\"|false": 0.035,
   "\"540p\"|true": 0.045,
   "\"720p\"|false": 0.045,
   "\"720p\"|true": 0.06,
   "\"1080p\"|false": 0.09,
   "\"1080p\"|true": 0.115
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. Rates without audio / with audio are 360p: $0.025 / $0.035; 540p: $0.035 / $0.045; 720p: $0.045 / $0.060; 1080p: $0.090 / $0.115. For example, a 5-second video at 720p costs $0.225 without audio or $0.300 with audio."
 },
 {
  "id": "fal-ai/pixverse/v6/text-to-video",
  "unit": "seconds",
  "base": 0.005,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|false": 0.025,
   "\"360p\"|true": 0.035,
   "\"540p\"|false": 0.035,
   "\"540p\"|true": 0.045,
   "\"720p\"|false": 0.045,
   "\"720p\"|true": 0.06,
   "\"1080p\"|false": 0.09,
   "\"1080p\"|true": 0.115
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. Rates without audio / with audio are 360p: $0.025 / $0.035; 540p: $0.035 / $0.045; 720p: $0.045 / $0.060; 1080p: $0.090 / $0.115. For example, a 5-second video at 720p costs $0.225 without audio or $0.300 with audio."
 },
 {
  "id": "fal-ai/pixverse/v6/transition",
  "unit": "seconds",
  "base": 0.005,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|false": 0.025,
   "\"360p\"|true": 0.035,
   "\"540p\"|false": 0.035,
   "\"540p\"|true": 0.045,
   "\"720p\"|false": 0.045,
   "\"720p\"|true": 0.06,
   "\"1080p\"|false": 0.09,
   "\"1080p\"|true": 0.115
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. Rates without audio / with audio are 360p: $0.025 / $0.035; 540p: $0.035 / $0.045; 720p: $0.045 / $0.060; 1080p: $0.090 / $0.115. For example, a 5-second video at 720p costs $0.225 without audio or $0.300 with audio."
 },
 {
  "id": "fal-ai/sam-3-1/image",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.01
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.01 per request."
 },
 {
  "id": "fal-ai/sam-3-1/image-rle",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.01
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.01 per request."
 },
 {
  "id": "fal-ai/sam-3/image",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.005
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.005 per request."
 },
 {
  "id": "fal-ai/sam-3/image-rle",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.005
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "(no pricing sentence) endpointBilling price 0.005 per unit; page description: \"Both endpoints cost $0.005 per request.\""
 },
 {
  "id": "fal-ai/veo3",
  "unit": "seconds",
  "base": 0.4,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"4s\"": 0.8,
   "\"720p\"|false|\"6s\"": 1.2,
   "\"720p\"|false|\"8s\"": 1.6,
   "\"720p\"|true|\"4s\"": 1.6,
   "\"720p\"|true|\"6s\"": 2.4,
   "\"720p\"|true|\"8s\"": 3.2,
   "\"1080p\"|false|\"4s\"": 0.8,
   "\"1080p\"|false|\"6s\"": 1.2,
   "\"1080p\"|false|\"8s\"": 1.6,
   "\"1080p\"|true|\"4s\"": 1.6,
   "\"1080p\"|true|\"6s\"": 2.4,
   "\"1080p\"|true|\"8s\"": 3.2
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "8s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generated, you will be charged $0.20 (audio off) or $0.40 (audio on). For example, a 5s video with audio on will cost $2."
 },
 {
  "id": "fal-ai/veo3.1/extend-video",
  "unit": "seconds",
  "base": 0.4,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"7s\"": 1.4,
   "\"720p\"|true|\"7s\"": 2.8
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "7s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generated, you will be charged $0.20 (audio off) or $0.40 (audio on). For example, a 5s video with audio on will cost $2."
 },
 {
  "id": "fal-ai/veo3.1/fast/extend-video",
  "unit": "seconds",
  "base": 0.15,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"7s\"": 0.7,
   "\"720p\"|true|\"7s\"": 1.05
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "7s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generated, you will be charged $0.10 (audio off) or $0.15 (audio on). For example, a 5s video with audio on will cost $0.75."
 },
 {
  "id": "fal-ai/veo3.1/fast/first-last-frame-to-video",
  "unit": "seconds",
  "base": 0.15,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"4s\"": 0.4,
   "\"720p\"|false|\"6s\"": 0.6,
   "\"720p\"|false|\"8s\"": 0.8,
   "\"720p\"|true|\"4s\"": 0.6,
   "\"720p\"|true|\"6s\"": 0.9,
   "\"720p\"|true|\"8s\"": 1.2,
   "\"1080p\"|false|\"4s\"": 0.4,
   "\"1080p\"|false|\"6s\"": 0.6,
   "\"1080p\"|false|\"8s\"": 0.8,
   "\"1080p\"|true|\"4s\"": 0.6,
   "\"1080p\"|true|\"6s\"": 0.9,
   "\"1080p\"|true|\"8s\"": 1.2,
   "\"4k\"|false|\"4s\"": 1.2,
   "\"4k\"|false|\"6s\"": 1.8,
   "\"4k\"|false|\"8s\"": 2.4,
   "\"4k\"|true|\"4s\"": 1.4,
   "\"4k\"|true|\"6s\"": 2.1,
   "\"4k\"|true|\"8s\"": 2.8
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "8s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generate you will be charged $0.10 without audio or $0.15 with audio for 720p or 1080p. At 4k, you will be charged $0.30 per second without audio, or $0.35 with. For example, a 5 second video at 1080p with audio on will cost $0.75."
 },
 {
  "id": "fal-ai/veo3.1/fast/image-to-video",
  "unit": "seconds",
  "base": 0.15,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"4s\"": 0.4,
   "\"720p\"|false|\"6s\"": 0.6,
   "\"720p\"|false|\"8s\"": 0.8,
   "\"720p\"|true|\"4s\"": 0.6,
   "\"720p\"|true|\"6s\"": 0.9,
   "\"720p\"|true|\"8s\"": 1.2,
   "\"1080p\"|false|\"4s\"": 0.4,
   "\"1080p\"|false|\"6s\"": 0.6,
   "\"1080p\"|false|\"8s\"": 0.8,
   "\"1080p\"|true|\"4s\"": 0.6,
   "\"1080p\"|true|\"6s\"": 0.9,
   "\"1080p\"|true|\"8s\"": 1.2,
   "\"4k\"|false|\"4s\"": 1.2,
   "\"4k\"|false|\"6s\"": 1.8,
   "\"4k\"|false|\"8s\"": 2.4,
   "\"4k\"|true|\"4s\"": 1.4,
   "\"4k\"|true|\"6s\"": 2.1,
   "\"4k\"|true|\"8s\"": 2.8
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "8s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generate you will be charged $0.10 without audio or $0.15 with audio for 720p or 1080p. At 4k, you will be charged $0.30 per second without audio, or $0.35 with. For example, a 5 second video at 1080p with audio on will cost $0.75."
 },
 {
  "id": "fal-ai/veo3.1/fast/reference-to-video",
  "unit": "seconds",
  "base": 0.15,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"8s\"": 0.8,
   "\"720p\"|true|\"8s\"": 1.2,
   "\"1080p\"|false|\"8s\"": 0.8,
   "\"1080p\"|true|\"8s\"": 1.2,
   "\"4k\"|false|\"8s\"": 2.4,
   "\"4k\"|true|\"8s\"": 2.8
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "8s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generate, you will be charged $0.10 (audio off) or $0.15 (audio on) for 720p or 1080p. At 4K, you will be charged $0.30 per second without audio, or $0.35 with. For example, a 5-second 1080p video with audio on will cost $0.75."
 },
 {
  "id": "fal-ai/veo3.1/first-last-frame-to-video",
  "unit": "seconds",
  "base": 0.4,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"4s\"": 0.8,
   "\"720p\"|false|\"6s\"": 1.2,
   "\"720p\"|false|\"8s\"": 1.6,
   "\"720p\"|true|\"4s\"": 1.6,
   "\"720p\"|true|\"6s\"": 2.4,
   "\"720p\"|true|\"8s\"": 3.2,
   "\"1080p\"|false|\"4s\"": 0.8,
   "\"1080p\"|false|\"6s\"": 1.2,
   "\"1080p\"|false|\"8s\"": 1.6,
   "\"1080p\"|true|\"4s\"": 1.6,
   "\"1080p\"|true|\"6s\"": 2.4,
   "\"1080p\"|true|\"8s\"": 3.2,
   "\"4k\"|false|\"4s\"": 1.6,
   "\"4k\"|false|\"6s\"": 2.4,
   "\"4k\"|false|\"8s\"": 3.2,
   "\"4k\"|true|\"4s\"": 2.4,
   "\"4k\"|true|\"6s\"": 3.6,
   "\"4k\"|true|\"8s\"": 4.8
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "8s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generate you will be charged $0.20 without audio or $0.40 with audio for 720p or 1080p. At 4k, you will be charged $0.40 per second without audio, or $0.60 with. For example, a 5 second video at 1080p with audio on will cost $2.00."
 },
 {
  "id": "fal-ai/veo3.1/lite",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"4s\"": 0.12,
   "\"720p\"|false|\"6s\"": 0.18,
   "\"720p\"|false|\"8s\"": 0.24,
   "\"720p\"|true|\"4s\"": 0.2,
   "\"720p\"|true|\"6s\"": 0.3,
   "\"720p\"|true|\"8s\"": 0.4,
   "\"1080p\"|false|\"4s\"": 0.2,
   "\"1080p\"|false|\"6s\"": 0.3,
   "\"1080p\"|false|\"8s\"": 0.4,
   "\"1080p\"|true|\"4s\"": 0.32,
   "\"1080p\"|true|\"6s\"": 0.48,
   "\"1080p\"|true|\"8s\"": 0.64
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "8s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generate you will be charged $0.05 for 720p with audio, $0.03 for 720p without audio, $0.08 for 1080p with audio or $0.05 for 1080p without audio. For example, a 4 second video at 720p with audio will cost $0.20."
 },
 {
  "id": "fal-ai/veo3.1/lite/first-last-frame-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"4s\"": 0.12,
   "\"720p\"|false|\"6s\"": 0.18,
   "\"720p\"|false|\"8s\"": 0.24,
   "\"720p\"|true|\"4s\"": 0.2,
   "\"720p\"|true|\"6s\"": 0.3,
   "\"720p\"|true|\"8s\"": 0.4,
   "\"1080p\"|false|\"4s\"": 0.2,
   "\"1080p\"|false|\"6s\"": 0.3,
   "\"1080p\"|false|\"8s\"": 0.4,
   "\"1080p\"|true|\"4s\"": 0.32,
   "\"1080p\"|true|\"6s\"": 0.48,
   "\"1080p\"|true|\"8s\"": 0.64
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "8s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generate you will be charged $0.05 for 720p with audio, $0.03 for 720p without audio, $0.08 for 1080p with audio or $0.05 for 1080p without audio. For example, a 4 second video at 720p with audio will cost $0.20."
 },
 {
  "id": "fal-ai/veo3.1/lite/image-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"4s\"": 0.12,
   "\"720p\"|false|\"6s\"": 0.18,
   "\"720p\"|false|\"8s\"": 0.24,
   "\"720p\"|true|\"4s\"": 0.2,
   "\"720p\"|true|\"6s\"": 0.3,
   "\"720p\"|true|\"8s\"": 0.4,
   "\"1080p\"|false|\"4s\"": 0.2,
   "\"1080p\"|false|\"6s\"": 0.3,
   "\"1080p\"|false|\"8s\"": 0.4,
   "\"1080p\"|true|\"4s\"": 0.32,
   "\"1080p\"|true|\"6s\"": 0.48,
   "\"1080p\"|true|\"8s\"": 0.64
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "8s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generate you will be charged $0.05 for 720p with audio, $0.03 for 720p without audio, $0.08 for 1080p with audio or $0.05 for 1080p without audio. For example, a 4 second video at 720p with audio will cost $0.20."
 },
 {
  "id": "fal-ai/veo3.1/reference-to-video",
  "unit": "seconds",
  "base": 0.4,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"8s\"": 1.6,
   "\"720p\"|true|\"8s\"": 3.2,
   "\"1080p\"|false|\"8s\"": 1.6,
   "\"1080p\"|true|\"8s\"": 3.2,
   "\"4k\"|false|\"8s\"": 3.2,
   "\"4k\"|true|\"8s\"": 4.8
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "8s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generate you will be charged $0.20 without audio or $0.40 with audio for 720p or 1080p. At 4k, you will be charged $0.40 per second without audio, or $0.60 with audio. For example, 8 second video at 1080p with audio on will cost $3.20"
 },
 {
  "id": "fal-ai/veo3/fast/image-to-video",
  "unit": "seconds",
  "base": 0.15,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"4s\"": 0.4,
   "\"720p\"|false|\"6s\"": 0.6,
   "\"720p\"|false|\"8s\"": 0.8,
   "\"720p\"|true|\"4s\"": 0.6,
   "\"720p\"|true|\"6s\"": 0.9,
   "\"720p\"|true|\"8s\"": 1.2,
   "\"1080p\"|false|\"4s\"": 0.4,
   "\"1080p\"|false|\"6s\"": 0.6,
   "\"1080p\"|false|\"8s\"": 0.8,
   "\"1080p\"|true|\"4s\"": 0.6,
   "\"1080p\"|true|\"6s\"": 0.9,
   "\"1080p\"|true|\"8s\"": 1.2
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "8s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generated, you will be charged $0.10 (audio off) or $0.15 (audio on). For example, a 5s video with audio on will cost $0.75."
 },
 {
  "id": "fal-ai/veo3/image-to-video",
  "unit": "seconds",
  "base": 0.4,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false|\"4s\"": 0.8,
   "\"720p\"|false|\"6s\"": 1.2,
   "\"720p\"|false|\"8s\"": 1.6,
   "\"720p\"|true|\"4s\"": 1.6,
   "\"720p\"|true|\"6s\"": 2.4,
   "\"720p\"|true|\"8s\"": 3.2,
   "\"1080p\"|false|\"4s\"": 0.8,
   "\"1080p\"|false|\"6s\"": 1.2,
   "\"1080p\"|false|\"8s\"": 1.6,
   "\"1080p\"|true|\"4s\"": 1.6,
   "\"1080p\"|true|\"6s\"": 2.4,
   "\"1080p\"|true|\"8s\"": 3.2
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "8s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every second of video you generated, you will be charged $0.20 (audio off) or $0.40 (audio on). For example, a 5s video with audio on will cost $2."
 },
 {
  "id": "fal-ai/vidu/q1/image-to-video",
  "unit": "credits",
  "base": 0.05,
  "settings": [],
  "rates": {
   "": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.40."
 },
 {
  "id": "fal-ai/vidu/q1/reference-to-video",
  "unit": "credits",
  "base": 0.05,
  "settings": [],
  "rates": {
   "": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.40."
 },
 {
  "id": "fal-ai/vidu/q1/start-end-to-video",
  "unit": "credits",
  "base": 0.05,
  "settings": [],
  "rates": {
   "": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 4s video your request will cost $0.40."
 },
 {
  "id": "fal-ai/vidu/q1/text-to-video",
  "unit": "credits",
  "base": 0.05,
  "settings": [],
  "rates": {
   "": 0.4
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.40."
 },
 {
  "id": "fal-ai/vidu/q2/image-to-video/pro",
  "unit": "videos",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|2": 0.2,
   "\"720p\"|3": 0.25,
   "\"720p\"|4": 0.3,
   "\"720p\"|5": 0.35,
   "\"720p\"|6": 0.4,
   "\"720p\"|7": 0.45,
   "\"720p\"|8": 0.5,
   "\"1080p\"|2": 0.5,
   "\"1080p\"|3": 0.6,
   "\"1080p\"|4": 0.7,
   "\"1080p\"|5": 0.8,
   "\"1080p\"|6": 0.9,
   "\"1080p\"|7": 1.0,
   "\"1080p\"|8": 1.1
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": 4
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 720 p your video request would cost $0.10 along with a $0.05 for every video second. For 1080 p each request will cost $0.30 along with $0.10 for every video second."
 },
 {
  "id": "fal-ai/vidu/q2/image-to-video/turbo",
  "unit": "videos",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|2": 0.1,
   "\"720p\"|3": 0.15,
   "\"720p\"|4": 0.2,
   "\"720p\"|5": 0.25,
   "\"720p\"|6": 0.3,
   "\"720p\"|7": 0.35,
   "\"720p\"|8": 0.4,
   "\"1080p\"|2": 0.3,
   "\"1080p\"|3": 0.35,
   "\"1080p\"|4": 0.4,
   "\"1080p\"|5": 0.45,
   "\"1080p\"|6": 0.5,
   "\"1080p\"|7": 0.55,
   "\"1080p\"|8": 0.6
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": 4
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 720 p each video second will cost $0.05. For 1080 p each request will cost $0.20 along with $0.05 for every video second."
 },
 {
  "id": "fal-ai/vidu/q2/reference-to-video/pro",
  "unit": "videos",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|1": 0.3,
   "\"720p\"|2": 0.3,
   "\"720p\"|3": 0.3,
   "\"720p\"|4": 0.3,
   "\"720p\"|5": 0.3,
   "\"720p\"|6": 0.3,
   "\"720p\"|7": 0.3,
   "\"720p\"|8": 0.3,
   "\"1080p\"|1": 0.3,
   "\"1080p\"|2": 0.4,
   "\"1080p\"|3": 0.5,
   "\"1080p\"|4": 0.6,
   "\"1080p\"|5": 0.7,
   "\"1080p\"|6": 0.8,
   "\"1080p\"|7": 0.9,
   "\"1080p\"|8": 1.0
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": 4
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "The model will cost $0.10 for every 360p video, $0.20 for every 520p video, $0.30 for 720 p video. For 1080 p the cost would be $0.20 along with $0.10 for every video second."
 },
 {
  "id": "fal-ai/vidu/q2/text-to-video",
  "unit": "videos",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "520p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|2": 0.1,
   "\"360p\"|3": 0.1,
   "\"360p\"|4": 0.1,
   "\"360p\"|5": 0.1,
   "\"360p\"|6": 0.1,
   "\"360p\"|7": 0.1,
   "\"360p\"|8": 0.1,
   "\"520p\"|2": 0.2,
   "\"520p\"|3": 0.2,
   "\"520p\"|4": 0.2,
   "\"520p\"|5": 0.2,
   "\"520p\"|6": 0.2,
   "\"520p\"|7": 0.2,
   "\"520p\"|8": 0.2,
   "\"720p\"|2": 0.3,
   "\"720p\"|3": 0.3,
   "\"720p\"|4": 0.3,
   "\"720p\"|5": 0.3,
   "\"720p\"|6": 0.3,
   "\"720p\"|7": 0.3,
   "\"720p\"|8": 0.3,
   "\"1080p\"|2": 0.4,
   "\"1080p\"|3": 0.5,
   "\"1080p\"|4": 0.6,
   "\"1080p\"|5": 0.7,
   "\"1080p\"|6": 0.8,
   "\"1080p\"|7": 0.9,
   "\"1080p\"|8": 1.0
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": 4
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "The model will cost $0.10 for every 360p video, $0.20 for every 520p video, $0.30 for 720 p video. For 1080 p the cost would be $0.20 along with $0.10 for every video second."
 },
 {
  "id": "fal-ai/vidu/q2/video-extension/pro",
  "unit": "videos",
  "base": 0.075,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|2": 0.15,
   "\"720p\"|3": 0.225,
   "\"720p\"|4": 0.3,
   "\"720p\"|5": 0.375,
   "\"720p\"|6": 0.45,
   "\"720p\"|7": 0.525,
   "\"1080p\"|2": 0.43,
   "\"1080p\"|3": 0.505,
   "\"1080p\"|4": 0.58,
   "\"1080p\"|5": 0.655,
   "\"1080p\"|6": 0.73,
   "\"1080p\"|7": 0.805
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": 4
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Each 360 p video will cost $0.15, each 520p video will cost $0.22. For 720 p each video second will cost $0.075. For 1080 p each video will cost $0.28 along with $0.075 per video second."
 },
 {
  "id": "fal-ai/vidu/q3/image-to-video",
  "unit": "videos",
  "base": 0.07,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.07,
   "\"540p\"": 0.07,
   "\"720p\"": 0.154,
   "\"1080p\"": 0.154
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 16,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.07 per video second for 360p and 540 p, cost will be 2.2x for 720p and 1080p resolution."
 },
 {
  "id": "fal-ai/vidu/q3/image-to-video/turbo",
  "unit": "videos",
  "base": 0.035,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.035,
   "\"540p\"": 0.035,
   "\"720p\"": 0.077,
   "\"1080p\"": 0.077
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 16,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.035 per video second for 360p and 540 p, cost will be 2.2x for 720p and 1080p resolution."
 },
 {
  "id": "fal-ai/vidu/q3/reference-to-video/mix",
  "unit": "videos",
  "base": 0.07,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.07,
   "\"540p\"": 0.07,
   "\"720p\"": 0.154,
   "\"1080p\"": 0.154
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 16,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.07 per video second for 360p and 540 p, cost will be 2.2x for 720p and 1080p resolution."
 },
 {
  "id": "fal-ai/vidu/q3/text-to-video",
  "unit": "videos",
  "base": 0.07,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.07,
   "\"540p\"": 0.07,
   "\"720p\"": 0.154,
   "\"1080p\"": 0.154
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 16,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.07 per video second for 360p and 540 p, cost will be 2.2x for 720p and 1080p resolution."
 },
 {
  "id": "fal-ai/vidu/q3/text-to-video/turbo",
  "unit": "videos",
  "base": 0.035,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.035,
   "\"540p\"": 0.035,
   "\"720p\"": 0.077,
   "\"1080p\"": 0.077
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 16,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.035 per video second for 360p and 540 p, cost will be 2.2x for 720p and 1080p resolution."
 },
 {
  "id": "fal-ai/vidu/q4/image-to-video",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "540p",
     "720p",
     "1080p",
     "2K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"540p\"": 0.045,
   "\"720p\"": 0.095,
   "\"1080p\"": 0.12,
   "\"2K\"": 0.19,
   "\"4K\"": 0.39
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 16,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated: $0.0315 at 540p, $0.0665 at 720p, $0.084 at 1080p, $0.133 at 2K, and $0.273 at 4K. For example, a 5-second video at 720p costs $0.3325. Note: these are promotional rates, 30% off until November 30, 2026, after which 540p is $0.045/second, 720p is $0.095/second, 1080p is $0.12/second, 2K is $0.19/second and 4K is $0.39/second."
 },
 {
  "id": "fal-ai/vidu/q4/reference-to-video",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "540p",
     "720p",
     "1080p",
     "2K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"540p\"": 0.045,
   "\"720p\"": 0.095,
   "\"1080p\"": 0.12,
   "\"2K\"": 0.19,
   "\"4K\"": 0.39
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 16,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated: $0.0315 at 540p, $0.0665 at 720p, $0.084 at 1080p, $0.133 at 2K, and $0.273 at 4K. Enabling audio does not change the price. For example, a 5-second video at 720p costs $0.3325. Note: these are promotional rates, 30% off until November 30, 2026, after which 540p is $0.045/second, 720p is $0.095/second, 1080p is $0.12/second, 2K is $0.19/second and 4K is $0.39/second."
 },
 {
  "id": "fal-ai/void-video-inpainting",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "enable_pass2_refinement",
    "default": false,
    "values": [
     true,
     false
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "true": 0.1,
   "false": 0.05
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [
   {
    "what": "SAM3 quad mask generation (mask_prompt given)",
    "lists": [],
    "singles": [
     "mask_prompt"
    ],
    "usd": 0.05,
    "per_output": false,
    "skip_first": false
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.05 per video. With Pass2 enabled it will cost $0.1 per video. Sam3 quad mask generation will cost an additional $0.05."
 },
 {
  "id": "fal-ai/wan-22-vace-fun-a14b/depth",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "auto",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.003125,
   "\"580p\"": 0.0046875,
   "\"720p\"": 0.00625
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 241,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "resolution",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\", its default, takes the resolution from the input video, which is not read here"
   },
   {
    "field": "match_input_num_frames",
    "values": [
     true
    ],
    "why": "it takes the length from the input video, which is not read here"
   },
   {
    "field": "num_interpolated_frames",
    "values": [
     1,
     2,
     3,
     4,
     5
    ],
    "why": "interpolated frames lengthen the video past num_frames, and fal's page does not say how they are billed"
   }
  ],
  "quote": "Your request will cost $0.10 per video second for 720p, $0.075 per video second for 580p, $0.05 per video second for 480p. Video seconds are calculated at 16 frames per second."
 },
 {
  "id": "fal-ai/wan-22-vace-fun-a14b/inpainting",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "auto",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.003125,
   "\"580p\"": 0.0046875,
   "\"720p\"": 0.00625
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 241,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "resolution",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\", its default, takes the resolution from the input video, which is not read here"
   },
   {
    "field": "match_input_num_frames",
    "values": [
     true
    ],
    "why": "it takes the length from the input video, which is not read here"
   },
   {
    "field": "num_interpolated_frames",
    "values": [
     1,
     2,
     3,
     4,
     5
    ],
    "why": "interpolated frames lengthen the video past num_frames, and fal's page does not say how they are billed"
   }
  ],
  "quote": "Your request will cost $0.10 per video second for 720p, $0.075 per video second for 580p, $0.05 per video second for 480p. Video seconds are calculated at 16 frames per second."
 },
 {
  "id": "fal-ai/wan-22-vace-fun-a14b/outpainting",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "auto",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.003125,
   "\"580p\"": 0.0046875,
   "\"720p\"": 0.00625
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 241,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "resolution",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\", its default, takes the resolution from the input video, which is not read here"
   },
   {
    "field": "match_input_num_frames",
    "values": [
     true
    ],
    "why": "it takes the length from the input video, which is not read here"
   },
   {
    "field": "num_interpolated_frames",
    "values": [
     1,
     2,
     3,
     4,
     5
    ],
    "why": "interpolated frames lengthen the video past num_frames, and fal's page does not say how they are billed"
   }
  ],
  "quote": "Your request will cost $0.10 per video second for 720p, $0.075 per video second for 580p, $0.05 per video second for 480p. Video seconds are calculated at 16 frames per second."
 },
 {
  "id": "fal-ai/wan-22-vace-fun-a14b/reframe",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "auto",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.003125,
   "\"580p\"": 0.0046875,
   "\"720p\"": 0.00625
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 241,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "resolution",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\", its default, takes the resolution from the input video, which is not read here"
   },
   {
    "field": "match_input_num_frames",
    "values": [
     true
    ],
    "why": "it takes the length from the input video, which is not read here",
    "or_absent": true
   },
   {
    "field": "num_interpolated_frames",
    "values": [
     1,
     2,
     3,
     4,
     5
    ],
    "why": "interpolated frames lengthen the video past num_frames, and fal's page does not say how they are billed"
   }
  ],
  "quote": "Your request will cost $0.10 per video second for 720p, $0.075 per video second for 580p, $0.05 per video second for 480p. Video seconds are calculated at 16 frames per second."
 },
 {
  "id": "fal-ai/wan-25-preview/image-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.05,
   "\"720p\"": 0.1,
   "\"1080p\"": 0.15
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 5,
   "max": 10,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.05 per second for 480p, $0.10 per second for 720p, $0.15 per second for 1080p."
 },
 {
  "id": "fal-ai/wan-25-preview/text-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.05,
   "\"720p\"": 0.1,
   "\"1080p\"": 0.15
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 5,
   "max": 10,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.05 per second for 480p, $0.10 per second for 720p, $0.15 per second for 1080p."
 },
 {
  "id": "fal-ai/wan-vace-14b",
  "unit": "seconds",
  "base": 0.08,
  "settings": [
   {
    "field": "resolution",
    "default": "auto",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.0025,
   "\"580p\"": 0.00375,
   "\"720p\"": 0.005
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 241,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "resolution",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\", its default, takes the resolution from the input video, which is not read here"
   },
   {
    "field": "match_input_num_frames",
    "values": [
     true
    ],
    "why": "it takes the length from the input video, which is not read here"
   },
   {
    "field": "num_interpolated_frames",
    "values": [
     1,
     2,
     3,
     4,
     5
    ],
    "why": "interpolated frames lengthen the video past num_frames, and fal's page does not say how they are billed"
   }
  ],
  "quote": "Your request will cost $0.08 per video second for 720p, $0.06 per video second for 580p, $0.04 per video second for 480p. Video seconds are calculated at 16 frames per second."
 },
 {
  "id": "fal-ai/wan-vace-14b/depth",
  "unit": "seconds",
  "base": 0.08,
  "settings": [
   {
    "field": "resolution",
    "default": "auto",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.0025,
   "\"580p\"": 0.00375,
   "\"720p\"": 0.005
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 241,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "resolution",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\", its default, takes the resolution from the input video, which is not read here"
   },
   {
    "field": "match_input_num_frames",
    "values": [
     true
    ],
    "why": "it takes the length from the input video, which is not read here"
   },
   {
    "field": "num_interpolated_frames",
    "values": [
     1,
     2,
     3,
     4,
     5
    ],
    "why": "interpolated frames lengthen the video past num_frames, and fal's page does not say how they are billed"
   }
  ],
  "quote": "Your request will cost $0.08 per video second for 720p, $0.06 per video second for 580p, $0.04 per video second for 480p. Video seconds are calculated at 16 frames per second."
 },
 {
  "id": "fal-ai/wan-vace-14b/inpainting",
  "unit": "seconds",
  "base": 0.08,
  "settings": [
   {
    "field": "resolution",
    "default": "auto",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.0025,
   "\"580p\"": 0.00375,
   "\"720p\"": 0.005
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 241,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "resolution",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\", its default, takes the resolution from the input video, which is not read here"
   },
   {
    "field": "match_input_num_frames",
    "values": [
     true
    ],
    "why": "it takes the length from the input video, which is not read here"
   },
   {
    "field": "num_interpolated_frames",
    "values": [
     1,
     2,
     3,
     4,
     5
    ],
    "why": "interpolated frames lengthen the video past num_frames, and fal's page does not say how they are billed"
   }
  ],
  "quote": "Your request will cost $0.08 per video second for 720p, $0.06 per video second for 580p, $0.04 per video second for 480p. Video seconds are calculated at 16 frames per second."
 },
 {
  "id": "fal-ai/wan-vace-14b/outpainting",
  "unit": "seconds",
  "base": 0.08,
  "settings": [
   {
    "field": "resolution",
    "default": "auto",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.0025,
   "\"580p\"": 0.00375,
   "\"720p\"": 0.005
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 241,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "resolution",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\", its default, takes the resolution from the input video, which is not read here"
   },
   {
    "field": "match_input_num_frames",
    "values": [
     true
    ],
    "why": "it takes the length from the input video, which is not read here"
   },
   {
    "field": "num_interpolated_frames",
    "values": [
     1,
     2,
     3,
     4,
     5
    ],
    "why": "interpolated frames lengthen the video past num_frames, and fal's page does not say how they are billed"
   }
  ],
  "quote": "Your request will cost $0.08 per video second for 720p, $0.06 per video second for 580p, $0.04 per video second for 480p. Video seconds are calculated at 16 frames per second."
 },
 {
  "id": "fal-ai/wan-vace-14b/pose",
  "unit": "seconds",
  "base": 0.08,
  "settings": [
   {
    "field": "resolution",
    "default": "auto",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.0025,
   "\"580p\"": 0.00375,
   "\"720p\"": 0.005
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 241,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "resolution",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\", its default, takes the resolution from the input video, which is not read here"
   },
   {
    "field": "match_input_num_frames",
    "values": [
     true
    ],
    "why": "it takes the length from the input video, which is not read here"
   },
   {
    "field": "num_interpolated_frames",
    "values": [
     1,
     2,
     3,
     4,
     5
    ],
    "why": "interpolated frames lengthen the video past num_frames, and fal's page does not say how they are billed"
   }
  ],
  "quote": "Your request will cost $0.08 per video second for 720p, $0.06 per video second for 580p, $0.04 per video second for 480p. Video seconds are calculated at 16 frames per second."
 },
 {
  "id": "fal-ai/wan-vace-14b/reframe",
  "unit": "seconds",
  "base": 0.08,
  "settings": [
   {
    "field": "resolution",
    "default": "auto",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.0025,
   "\"580p\"": 0.00375,
   "\"720p\"": 0.005
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 241,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "resolution",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\", its default, takes the resolution from the input video, which is not read here"
   },
   {
    "field": "match_input_num_frames",
    "values": [
     true
    ],
    "why": "it takes the length from the input video, which is not read here",
    "or_absent": true
   },
   {
    "field": "num_interpolated_frames",
    "values": [
     1,
     2,
     3,
     4,
     5
    ],
    "why": "interpolated frames lengthen the video past num_frames, and fal's page does not say how they are billed"
   }
  ],
  "quote": "Your request will cost $0.08 per video second for 720p, $0.06 per video second for 580p, $0.04 per video second for 480p. Video seconds are calculated at 16 frames per second."
 },
 {
  "id": "fal-ai/wan/v2.2-14b/speech-to-video",
  "unit": "seconds",
  "base": 0.2,
  "settings": [
   {
    "field": "resolution",
    "default": "480p",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.00625,
   "\"580p\"": 0.009375,
   "\"720p\"": 0.0125
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 80,
   "min": 40,
   "max": 120,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.20 per video second for 720p, $0.15 per video second for 580p, $0.10 per video second for 480p. Video seconds are calculated at 16 frames per second."
 },
 {
  "id": "fal-ai/wan/v2.2-a14b/image-to-video",
  "unit": "seconds",
  "base": 0.08,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   },
   {
    "field": "num_interpolated_frames",
    "default": 1,
    "values": [
     0,
     1,
     2,
     3,
     4
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"|0": 0.0025,
   "\"480p\"|1": 0.005,
   "\"480p\"|2": 0.0075,
   "\"480p\"|3": 0.01,
   "\"480p\"|4": 0.0125,
   "\"580p\"|0": 0.00375,
   "\"580p\"|1": 0.0075,
   "\"580p\"|2": 0.01125,
   "\"580p\"|3": 0.015,
   "\"580p\"|4": 0.01875,
   "\"720p\"|0": 0.005,
   "\"720p\"|1": 0.01,
   "\"720p\"|2": 0.015,
   "\"720p\"|3": 0.02,
   "\"720p\"|4": 0.025
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 161,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.08 per video second for 720p, $0.06 per video second for 580p, $0.04 per video second for 480p. Video seconds are calculated at 16 frames per second. [Interpolated frames (num_interpolated_frames, default 1) are held as billed frames: the page does not say whether fal bills only the frames it generates, and a hold is the most a job can cost.]"
 },
 {
  "id": "fal-ai/wan/v2.2-a14b/image-to-video/lora",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "num_interpolated_frames",
    "default": 1,
    "values": [
     0,
     1,
     2,
     3,
     4
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "0": 0.00625,
   "1": 0.0125,
   "2": 0.01875,
   "3": 0.025,
   "4": 0.03125
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 161,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.1 per second. [Billed in video seconds of 16 frames, as the family's other pages state.] [Interpolated frames (num_interpolated_frames, default 1) are held as billed frames: the page does not say whether fal bills only the frames it generates, and a hold is the most a job can cost.]"
 },
 {
  "id": "fal-ai/wan/v2.2-a14b/text-to-video",
  "unit": "seconds",
  "base": 0.08,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   },
   {
    "field": "num_interpolated_frames",
    "default": 1,
    "values": [
     0,
     1,
     2,
     3,
     4
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"|0": 0.0025,
   "\"480p\"|1": 0.005,
   "\"480p\"|2": 0.0075,
   "\"480p\"|3": 0.01,
   "\"480p\"|4": 0.0125,
   "\"580p\"|0": 0.00375,
   "\"580p\"|1": 0.0075,
   "\"580p\"|2": 0.01125,
   "\"580p\"|3": 0.015,
   "\"580p\"|4": 0.01875,
   "\"720p\"|0": 0.005,
   "\"720p\"|1": 0.01,
   "\"720p\"|2": 0.015,
   "\"720p\"|3": 0.02,
   "\"720p\"|4": 0.025
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 161,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.08 per video second for 720p, $0.06 per video second for 580p, $0.04 per video second for 480p. Video seconds are calculated at 16 frames per second. [Interpolated frames (num_interpolated_frames, default 1) are held as billed frames: the page does not say whether fal bills only the frames it generates, and a hold is the most a job can cost.]"
 },
 {
  "id": "fal-ai/wan/v2.2-a14b/text-to-video/lora",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "num_interpolated_frames",
    "default": 1,
    "values": [
     0,
     1,
     2,
     3,
     4
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "0": 0.00625,
   "1": 0.0125,
   "2": 0.01875,
   "3": 0.025,
   "4": 0.03125
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 161,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.1 per second. [Billed in video seconds of 16 frames, as the family's other pages state.] [Interpolated frames (num_interpolated_frames, default 1) are held as billed frames: the page does not say whether fal bills only the frames it generates, and a hold is the most a job can cost.]"
 },
 {
  "id": "fal-ai/wan/v2.2-a14b/video-to-video",
  "unit": "seconds",
  "base": 0.08,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "480p",
     "580p",
     "720p"
    ],
    "default_unknown": false
   },
   {
    "field": "num_interpolated_frames",
    "default": 1,
    "values": [
     0,
     1,
     2,
     3,
     4
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"|0": 0.0025,
   "\"480p\"|1": 0.005,
   "\"480p\"|2": 0.0075,
   "\"480p\"|3": 0.01,
   "\"480p\"|4": 0.0125,
   "\"580p\"|0": 0.00375,
   "\"580p\"|1": 0.0075,
   "\"580p\"|2": 0.01125,
   "\"580p\"|3": 0.015,
   "\"580p\"|4": 0.01875,
   "\"720p\"|0": 0.005,
   "\"720p\"|1": 0.01,
   "\"720p\"|2": 0.015,
   "\"720p\"|3": 0.02,
   "\"720p\"|4": 0.025
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "num_frames",
   "default": 81,
   "min": 17,
   "max": 161,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.08 per video second for 720p, $0.06 per video second for 580p, $0.04 per video second for 480p. Video seconds are calculated at 16 frames per second. [Interpolated frames (num_interpolated_frames, default 1) are held as billed frames: the page does not say whether fal bills only the frames it generates, and a hold is the most a job can cost.]"
 },
 {
  "id": "fal-ai/wan/v2.7/edit-video",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.1,
   "\"1080p\"": 0.15
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 2,
   "max": 10,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "values": [
     0
    ],
    "or_absent": true,
    "why": "0, its default, matches the input video's length, which is not read here"
   }
  ],
  "quote": "Your request will cost $0.1 for 720p and $0.15 for 1080p per second of output video."
 },
 {
  "id": "fal-ai/wan/v2.7/image-to-video",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.1,
   "\"1080p\"": 0.15
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "video_url",
    "present": true,
    "why": "a video to continue from may be billed by its length, which is not read here"
   }
  ],
  "quote": "Your request will cost $0.10 per second for 720p resolution. For 1080p your request will cost $0.15 per second."
 },
 {
  "id": "fal-ai/wan/v2.7/reference-to-video",
  "unit": "seconds",
  "base": 0.1,
  "settings": [],
  "rates": {
   "": 0.1
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 10,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "reference_video_urls",
    "present": true,
    "why": "fal bills each reference video's seconds too, and their length is not read here"
   }
  ],
  "quote": "Your request will cost $0.10 per second. When video inputs are provided, billing duration is calculated as input video duration + output video duration. For example, an 8s input video with a 3s output will be billed for 11 seconds ($1.10)."
 },
 {
  "id": "fal-ai/wan/v2.7/text-to-video",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.1,
   "\"1080p\"": 0.15
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 2,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.10 per second for 720p resolution. For 1080p your request will cost $0.15 per second."
 },
 {
  "id": "google/gemini-omni-flash/v1.1/image-to-video",
  "unit": "seconds",
  "base": 0.03,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.03,
   "\"720p\"": 0.1,
   "\"1080p\"": 0.15,
   "\"4k\"": 0.3
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 8,
   "min": 3,
   "max": 10,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of output video, by resolution. For 360p, your request will cost $0.03 per second; for 720p, $0.10 per second; for 1080p, $0.15 per second; and for 4K, $0.30 per second. A 10-second 1080p clip costs $1.50, while the same clip at 360p costs $0.30."
 },
 {
  "id": "google/gemini-omni-flash/v1.1/reference-to-video",
  "unit": "seconds",
  "base": 0.03,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.03,
   "\"720p\"": 0.1,
   "\"1080p\"": 0.15,
   "\"4k\"": 0.3
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 8,
   "min": 3,
   "max": 10,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of output video, by resolution. For 360p, your request will cost $0.03 per second; for 720p, $0.10 per second; for 1080p, $0.15 per second; and for 4K, $0.30 per second. A 10-second 1080p clip costs $1.50, while the same clip at 360p costs $0.30."
 },
 {
  "id": "google/gemini-omni-flash/v1.1/text-to-video",
  "unit": "seconds",
  "base": 0.03,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.03,
   "\"720p\"": 0.1,
   "\"1080p\"": 0.15,
   "\"4k\"": 0.3
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 8,
   "min": 3,
   "max": 10,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of output video, by resolution. For 360p, your request will cost $0.03 per second; for 720p, $0.10 per second; for 1080p, $0.15 per second; and for 4K, $0.30 per second. A 10-second 1080p clip costs $1.50, while the same clip at 360p costs $0.30."
 },
 {
  "id": "google/gemini-omni-flash/v1.2/image-to-video",
  "unit": "seconds",
  "base": 0.0273,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.0273,
   "\"720p\"": 0.0819,
   "\"1080p\"": 0.1229,
   "\"4k\"": 0.2457
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 8,
   "min": 3,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0.196608,
  "refuse_when": [],
  "quote": "Billing is calculated per second of output video, by resolution. For 360p, your request will cost $0.0273 per second; for 720p, $0.0819 per second; for 1080p, $0.1229 per second; and for 4K, $0.2457 per second. Native audio is included, and the input images are not billed. A 10-second 720p clip costs about $0.82, and the same clip at 1080p costs about $1.23. You will also be charged for input tokens at a rate of $1.50 per million tokens (tokens of text / image / video)."
 },
 {
  "id": "google/gemini-omni-flash/v1.2/text-to-video",
  "unit": "seconds",
  "base": 0.0273,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"": 0.0273,
   "\"720p\"": 0.0819,
   "\"1080p\"": 0.1229,
   "\"4k\"": 0.2457
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 8,
   "min": 3,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0.196608,
  "refuse_when": [],
  "quote": "Billing is calculated per second of output video, by resolution. For 360p, your request will cost $0.0273 per second; for 720p, $0.0819 per second; for 1080p, $0.1229 per second; and for 4K, $0.2457 per second. Native audio is included. A 10-second 720p clip costs about $0.82, and the same clip at 1080p costs about $1.23. You will also be charged for input tokens at a rate of $1.50 per million tokens (tokens of text / image / video)."
 },
 {
  "id": "heygen/heygen-video/image-to-video",
  "unit": "seconds",
  "base": 0.02,
  "settings": [
   {
    "field": "resolution",
    "default": "768p",
    "values": [
     "480p",
     "768p",
     "1080p",
     "2k"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.02,
   "\"768p\"": 0.035,
   "\"1080p\"": 0.075,
   "\"2k\"": 0.075
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.02 per second at 480p, $0.035 per second at 768p, and $0.075 per second at 1080p and 2K."
 },
 {
  "id": "heygen/heygen-video/reference-to-video",
  "unit": "seconds",
  "base": 0.02,
  "settings": [
   {
    "field": "resolution",
    "default": "768p",
    "values": [
     "480p",
     "768p",
     "1080p",
     "2k"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.025,
   "\"768p\"": 0.05,
   "\"1080p\"": 0.08,
   "\"2k\"": 0.095
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.025 per second at 480p, $0.05 at 768p, $0.08 at 1080p and $0.095 at 2K."
 },
 {
  "id": "heygen/heygen-video/text-to-video",
  "unit": "seconds",
  "base": 0.02,
  "settings": [
   {
    "field": "resolution",
    "default": "768p",
    "values": [
     "480p",
     "768p",
     "1080p",
     "2k"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.02,
   "\"768p\"": 0.035,
   "\"1080p\"": 0.075,
   "\"2k\"": 0.075
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.02 per second at 480p, $0.035 per second at 768p, and $0.075 per second at 1080p and 2K."
 },
 {
  "id": "hitem3d/hi3d/image-to-relief",
  "unit": "credits",
  "base": 0.02,
  "settings": [],
  "rates": {
   "": 0.2
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.2 per generation."
 },
 {
  "id": "ideogram/vector/image-to-vector",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.1
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is $0.10 per generated SVG, in both default and simple modes. Converting one image into one SVG costs $0.10."
 },
 {
  "id": "ideogram/vector/text-to-vector",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "quality",
    "default": "medium",
    "values": [
     "low",
     "medium",
     "high"
    ],
    "default_unknown": false
   },
   {
    "field": "image_urls",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "\"low\"|false": 0.13,
   "\"low\"|true": 0.13,
   "\"medium\"|false": 0.16,
   "\"medium\"|true": 0.16,
   "\"high\"|false": 0.2,
   "\"high\"|true": 0.32
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 8
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is per generated SVG: $0.13 for low, $0.16 for medium, and $0.20 for high quality. With reference images, high quality costs $0.32 per SVG; low and medium prices are unchanged. For example, 2 medium-quality SVGs cost $0.32."
 },
 {
  "id": "kling/v4/flash/reference-to-video",
  "unit": "seconds",
  "base": 0.094,
  "settings": [],
  "rates": {
   "": 0.094
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 20,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "video_urls",
    "present": true,
    "why": "with video references fal bills the input video's seconds too, and their length is not read here"
   },
   {
    "field": "elements",
    "present": true,
    "why": "an element may be a video, which fal bills at another rate on the input video's seconds, not read here"
   }
  ],
  "quote": "Video costs $0.094 per second at 720p. With video references, it costs $0.063 per second, billed on the output duration plus the greater of the input video duration and the output duration. [Jobs with video references or elements are refused.]"
 },
 {
  "id": "kling/v4/image-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "2K",
    "values": [
     "2K",
     "4K",
     "8K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"2K\"": 0.063,
   "\"4K\"": 0.094,
   "\"8K\"": 0.157
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 9
  },
  "seconds": null,
  "per_length": null,
  "extras": [
   {
    "what": "reference image or element",
    "lists": [
     "image_urls",
     "elements"
    ],
    "singles": [],
    "usd": 0.003,
    "per_output": false,
    "skip_first": false
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "result_type",
    "values": [
     "series"
    ],
    "or_absent": false,
    "why": "series mode returns series_amount images, not num_images; the table has one count field"
   }
  ],
  "quote": "Your request will cost $0.063 per image at 2K, $0.094 at 4K and $0.157 at 8K, plus $0.003 per reference image or element. You pay for each image returned, so a request for 4 images at 2K with 1 reference image costs $0.255. Failed requests are not charged."
 },
 {
  "id": "kling/v4/image-to-video",
  "unit": "seconds",
  "base": 0.157,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   },
   {
    "field": "hdr",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false": 0.157,
   "\"1080p\"|false": 0.235,
   "\"1080p\"|true": 0.282,
   "\"4k\"|false": 0.549,
   "\"4k\"|true": 0.627
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "Each second of output costs $0.157 at 720p, $0.235 at 1080p, or $0.549 at 4K. HDR adds $0.047 per output second at 1080p or $0.078 per output second at 4K. For example, a 5-second 4K video costs $2.745 in SDR or $3.135 in HDR."
 },
 {
  "id": "kling/v4/long-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "skill",
    "default": "webpage",
    "values": [
     "ecommerce",
     "webpage"
    ],
    "default_unknown": false
   },
   {
    "field": "length",
    "default": "medium",
    "values": [
     "short",
     "medium",
     "long"
    ],
    "default_unknown": false
   },
   {
    "field": "resolution",
    "default": "1K",
    "values": [
     "1K",
     "2K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"ecommerce\"|\"short\"|\"1K\"": 0.235,
   "\"ecommerce\"|\"short\"|\"2K\"": 0.282,
   "\"ecommerce\"|\"medium\"|\"1K\"": 0.47,
   "\"ecommerce\"|\"medium\"|\"2K\"": 0.549,
   "\"ecommerce\"|\"long\"|\"1K\"": 0.784,
   "\"ecommerce\"|\"long\"|\"2K\"": 0.862,
   "\"webpage\"|\"short\"|\"1K\"": 0.549,
   "\"webpage\"|\"short\"|\"2K\"": 0.596,
   "\"webpage\"|\"medium\"|\"1K\"": 0.549,
   "\"webpage\"|\"medium\"|\"2K\"": 0.596,
   "\"webpage\"|\"long\"|\"1K\"": 0.549,
   "\"webpage\"|\"long\"|\"2K\"": 0.596
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [
   {
    "what": "reference image",
    "lists": [
     "image_urls"
    ],
    "singles": [
     "subject_image_url",
     "style_image_url"
    ],
    "usd": 0.003,
    "per_output": false,
    "skip_first": false
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost, per long image: - Webpage: $0.549 at 1K, $0.596 at 2K - Ecommerce, short: $0.235 at 1K, $0.282 at 2K - Ecommerce, medium: $0.470 at 1K, $0.549 at 2K - Ecommerce, long: $0.784 at 1K, $0.862 at 2K Each reference image adds $0.003: style or subject images on webpage, product images on ecommerce. Length applies to ecommerce only. Failed requests are not charged."
 },
 {
  "id": "kling/v4/reference-to-video",
  "unit": "seconds",
  "base": 0.157,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   },
   {
    "field": "hdr",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false": 0.157,
   "\"1080p\"|false": 0.235,
   "\"1080p\"|true": 0.282,
   "\"4k\"|false": 0.549,
   "\"4k\"|true": 0.627
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "video_urls",
    "present": true,
    "why": "with video references fal bills the input video's seconds too, and their length is not read here"
   },
   {
    "field": "elements",
    "present": true,
    "why": "an element may be a video, which fal bills at another rate on the input video's seconds, not read here"
   },
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "Without video input, each second of output costs $0.157 at 720p, $0.235 at 1080p, or $0.549 at 4K. With video references or video elements, the rate is $0.094 per billable second at 720p, $0.141 at 1080p, or $0.329 at 4K. Billable seconds equal the input plus output duration, with a minimum of twice the output duration. HDR adds $0.047 per output second at 1080p or $0.078 per output second at 4K. [Jobs with video references or elements are refused.]"
 },
 {
  "id": "kling/v4/text-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "2K",
    "values": [
     "2K",
     "4K",
     "8K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"2K\"": 0.063,
   "\"4K\"": 0.094,
   "\"8K\"": 0.157
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 9
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "result_type",
    "values": [
     "series"
    ],
    "or_absent": false,
    "why": "series mode returns series_amount images, not num_images; the table has one count field"
   }
  ],
  "quote": "Your request will cost $0.063 per image at 2K, $0.094 at 4K and $0.157 at 8K. You pay for each image returned, so a request for 4 images at 2K costs $0.252. Failed requests are not charged."
 },
 {
  "id": "kling/v4/text-to-video",
  "unit": "seconds",
  "base": 0.157,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p",
     "4k"
    ],
    "default_unknown": false
   },
   {
    "field": "hdr",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|false": 0.157,
   "\"1080p\"|false": 0.235,
   "\"1080p\"|true": 0.282,
   "\"4k\"|false": 0.549,
   "\"4k\"|true": 0.627
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "multi_prompt",
    "present": true,
    "why": "its shots each name a length, and fal's page does not say whether the job is billed at its duration or at its shots' sum"
   }
  ],
  "quote": "Each second of output costs $0.157 at 720p, $0.235 at 1080p, or $0.549 at 4K. HDR adds $0.047 per output second at 1080p or $0.078 per output second at 4K. For example, a 5-second 4K video costs $2.745 in SDR or $3.135 in HDR."
 },
 {
  "id": "krea/v2/large/text-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_style_references",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false": 0.06,
   "true": 0.065
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every image you generate, you will be charged $0.060 (text-to-image) or $0.065 (using image_style_references). [billingMessage: Standard text-to-image generations cost $0.060 per image. If you use image_style_references, the price is $0.065 per image.]"
 },
 {
  "id": "krea/v2/medium/text-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_style_references",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false": 0.03,
   "true": 0.035
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every image you generate, you will be charged $0.030 (text-to-image) or $0.035 (using image_style_references)."
 },
 {
  "id": "krea/v2/medium/turbo/text-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_style_references",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false": 0.015,
   "true": 0.0175
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every image you generate, you will be charged $0.015 (text-to-image) or $0.0175 (using image_style_references)."
 },
 {
  "id": "lightricks/ltx-2.5/image-to-video/fast",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.09,
   "\"1080p\"": 0.13,
   "\"1440p\"": 0.19,
   "\"2160p\"": 0.3
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 6,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated: $0.09 at 720p, $0.13 at 1080p, $0.19 at 1440p, and $0.30 at 4K. Native audio is included at every resolution. For example, a 10-second video at 1080p costs $1.30."
 },
 {
  "id": "lightricks/ltx-2.5/image-to-video/pro",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.12,
   "\"1080p\"": 0.17
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 6,
   "max": 10,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.12 per second for 720p or $0.17 per second for 1080p."
 },
 {
  "id": "lightricks/ltx-2.5/text-to-video/fast",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p",
     "1440p",
     "2160p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.09,
   "\"1080p\"": 0.13,
   "\"1440p\"": 0.19,
   "\"2160p\"": 0.3
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 6,
   "max": 20,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated: $0.09 at 720p, $0.13 at 1080p, $0.19 at 1440p, and $0.30 at 4K. Native audio is included at every resolution. For example, a 10-second video at 1080p costs $1.30."
 },
 {
  "id": "lightricks/ltx-2.5/text-to-video/pro",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.12,
   "\"1080p\"": 0.17
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 6,
   "max": 10,
   "least": null,
   "string": false,
   "auto": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.12 per second for 720p or $0.17 per second for 1080p."
 },
 {
  "id": "luma/agent/ray/v3.2/image-to-video",
  "unit": "seconds",
  "base": 0.03,
  "settings": [
   {
    "field": "resolution",
    "default": "540p",
    "values": [
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "hdr",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   },
   {
    "field": "exr_export",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"540p\"|false|false|\"5s\"": 0.15,
   "\"720p\"|false|false|\"5s\"": 0.3,
   "\"720p\"|true|false|\"5s\"": 0.6,
   "\"720p\"|true|true|\"5s\"": 0.9,
   "\"1080p\"|false|false|\"5s\"": 1.2,
   "\"1080p\"|true|false|\"5s\"": 2.4,
   "\"1080p\"|true|true|\"5s\"": 3.6
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.15 for 540p, $0.30 for 720p and $1.20 for 1080p. 10s is not available for image-to-video (start-frame requirement). HDR (5s) costs $0.60 at 720p and $2.40 at 1080p; HDR + EXR (5s) costs $0.90 at 720p and $3.60 at 1080p (540p not available in HDR). For $1 you can run this model approximately 6 times (540p/5s). [The page states no 10s price for this endpoint; 10s is refused.]"
 },
 {
  "id": "luma/agent/ray/v3.2/text-to-video",
  "unit": "seconds",
  "base": 0.03,
  "settings": [
   {
    "field": "resolution",
    "default": "540p",
    "values": [
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "hdr",
    "default": false,
    "values": [
     false
    ],
    "default_unknown": false
   },
   {
    "field": "exr_export",
    "default": false,
    "values": [
     false
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"540p\"|false|false|\"5s\"": 0.5,
   "\"540p\"|false|false|\"10s\"": 1.0,
   "\"720p\"|false|false|\"5s\"": 1.0,
   "\"720p\"|false|false|\"10s\"": 2.0,
   "\"1080p\"|false|false|\"5s\"": 2.0,
   "\"1080p\"|false|false|\"10s\"": 4.0
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated by video duration and resolution. A 5-second video costs $0.50 at 540p, $1.00 at 720p, or $2.00 at 1080p; a 10-second video costs $1.00, $2.00, or $4.00, respectively. [The page states no HDR price for this endpoint; HDR is refused.]"
 },
 {
  "id": "luma/agent/ray/v3.2/video-to-video",
  "unit": "seconds",
  "base": 0.03,
  "settings": [
   {
    "field": "resolution",
    "default": "540p",
    "values": [
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "hdr",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   },
   {
    "field": "exr_export",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"540p\"|false|false|\"5s\"": 0.72,
   "\"540p\"|false|false|\"10s\"": 1.44,
   "\"720p\"|false|false|\"5s\"": 1.08,
   "\"720p\"|false|false|\"10s\"": 2.16,
   "\"720p\"|true|false|\"5s\"": 2.16,
   "\"720p\"|true|false|\"10s\"": 4.32,
   "\"720p\"|true|true|\"5s\"": 3.24,
   "\"720p\"|true|true|\"10s\"": 6.48,
   "\"1080p\"|false|false|\"5s\"": 2.16,
   "\"1080p\"|false|false|\"10s\"": 4.32,
   "\"1080p\"|true|false|\"5s\"": 4.32,
   "\"1080p\"|true|false|\"10s\"": 8.64,
   "\"1080p\"|true|true|\"5s\"": 6.48,
   "\"1080p\"|true|true|\"10s\"": 12.96
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": {
   "field": "duration",
   "default": "5s"
  },
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 5s video your request will cost $0.72 for 540p, $1.08 for 720p and $2.16 for 1080p. For 10s, $1.44 at 540p, $2.16 at 720p and $4.32 at 1080p. HDR (720p/1080p only) costs $2.16/$4.32 at 5s and $4.32/$8.64 at 10s; HDR + EXR costs $3.24/$6.48 at 5s and $6.48/$12.96 at 10s (540p not available in HDR). For $1 you can run this model approximately 1 time (540p/5s)."
 },
 {
  "id": "minimax/h3-max-turbo/extend-video",
  "unit": "seconds",
  "base": 0.025,
  "settings": [
   {
    "field": "resolution",
    "default": "768P",
    "values": [
     "480P",
     "768P",
     "1080P",
     "2K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480P\"": 0.025,
   "\"768P\"": 0.04,
   "\"1080P\"": 0.08,
   "\"2K\"": 0.16
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 0.71,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of newly generated video. Your request will cost $0.025 per second at 480p, $0.04 per second at 768p, $0.08 per second at 1080p, and $0.16 per second at 2K. Billing applies to the requested continuation duration, not the original video."
 },
 {
  "id": "minimax/h3-max-turbo/image-to-video",
  "unit": "seconds",
  "base": 0.025,
  "settings": [
   {
    "field": "resolution",
    "default": "768P",
    "values": [
     "480P",
     "768P",
     "1080P"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480P\"": 0.025,
   "\"768P\"": 0.04,
   "\"1080P\"": 0.08
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 0.92,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of generated video. Video costs $0.025 per second at 480p, $0.04 per second at 768p and $0.08 per second at 1080p. A 5-second video at 768p costs $0.20."
 },
 {
  "id": "minimax/h3-max-turbo/text-to-video",
  "unit": "seconds",
  "base": 0.025,
  "settings": [
   {
    "field": "resolution",
    "default": "768P",
    "values": [
     "480P",
     "768P",
     "1080P"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480P\"": 0.025,
   "\"768P\"": 0.04,
   "\"1080P\"": 0.08
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 0.92,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of generated video. Video costs $0.025 per second at 480p, $0.04 per second at 768p and $0.08 per second at 1080p. A 5-second video at 768p costs $0.20."
 },
 {
  "id": "minimax/h3-max/camera-controls",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "480P",
    "values": [
     "480P",
     "768P",
     "1080P"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480P\"": 0.05,
   "\"768P\"": 0.08,
   "\"1080P\"": 0.16
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 0.92,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of generated video. Video costs $0.05 per second at 480p, $0.08 per second at 768p and $0.16 per second at 1080p. A 5-second video at 768p costs $0.40."
 },
 {
  "id": "minimax/h3-max/image-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "768P",
    "values": [
     "480P",
     "768P",
     "1080P"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480P\"": 0.05,
   "\"768P\"": 0.08,
   "\"1080P\"": 0.16
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 0.92,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of generated video. Video costs $0.05 per second at 480p, $0.08 per second at 768p and $0.16 per second at 1080p. A 5-second video at 768p costs $0.40."
 },
 {
  "id": "minimax/h3-max/text-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "768P",
    "values": [
     "480P",
     "768P",
     "1080P"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480P\"": 0.05,
   "\"768P\"": 0.08,
   "\"1080P\"": 0.16
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 0.92,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of generated video. Video costs $0.05 per second at 480p, $0.08 per second at 768p and $0.16 per second at 1080p. A 5-second video at 768p costs $0.40."
 },
 {
  "id": "minimax/h3/image-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "2K",
    "values": [
     "480P",
     "768P",
     "2K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480P\"": 0.05,
   "\"768P\"": 0.06,
   "\"2K\"": 0.13,
   "\"4K\"": 0.16
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.05 per second at 480p, $0.06 per second at 768p, $0.13 per second at 2K and $0.16 per second at 4K."
 },
 {
  "id": "minimax/h3/image-to-video/lora",
  "unit": "seconds",
  "base": 0.0625,
  "settings": [
   {
    "field": "resolution",
    "default": "2K",
    "values": [
     "480P",
     "768P",
     "2K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480P\"": 0.0625,
   "\"768P\"": 0.075,
   "\"2K\"": 0.1625,
   "\"4K\"": 0.2
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.0625 per second at 480p, $0.075 per second at 768p, $0.1625 per second at 2K and $0.20 per second at 4K."
 },
 {
  "id": "minimax/h3/reference-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "2K",
    "values": [
     "480P",
     "768P",
     "2K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480P\"": 0.05,
   "\"768P\"": 0.06,
   "\"2K\"": 0.13,
   "\"4K\"": 0.16
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [
   {
    "what": "reference image",
    "lists": [
     "reference_image_urls"
    ],
    "singles": [],
    "usd": 0.08,
    "per_output": false,
    "skip_first": true
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.05 per second at 480p, $0.06 per second at 768p, $0.13 per second at 2K and $0.16 per second at 4K; the first 5 reference images are free and each additional image costs $0.08. [Reference images are held at $0.08 each after the first, the most the first five free ones can save being $0.32.]"
 },
 {
  "id": "minimax/h3/reference-to-video/lora",
  "unit": "seconds",
  "base": 0.0625,
  "settings": [
   {
    "field": "resolution",
    "default": "2K",
    "values": [
     "480P",
     "768P",
     "2K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480P\"": 0.0625,
   "\"768P\"": 0.075,
   "\"2K\"": 0.1625,
   "\"4K\"": 0.2
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.0625 per second at 480p, $0.075 per second at 768p, $0.1625 per second at 2K and $0.20 per second at 4K."
 },
 {
  "id": "minimax/h3/text-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "2K",
    "values": [
     "480P",
     "768P",
     "2K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480P\"": 0.05,
   "\"768P\"": 0.06,
   "\"2K\"": 0.13,
   "\"4K\"": 0.16
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.05 per second at 480p, $0.06 per second at 768p, $0.13 per second at 2K and $0.16 per second at 4K."
 },
 {
  "id": "minimax/h3/text-to-video/lora",
  "unit": "seconds",
  "base": 0.0625,
  "settings": [
   {
    "field": "resolution",
    "default": "2K",
    "values": [
     "480P",
     "768P",
     "2K",
     "4K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480P\"": 0.0625,
   "\"768P\"": 0.075,
   "\"2K\"": 0.1625,
   "\"4K\"": 0.2
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Video costs $0.0625 per second at 480p, $0.075 per second at 768p, $0.1625 per second at 2K and $0.20 per second at 4K."
 },
 {
  "id": "minimax/music-3",
  "unit": "seconds",
  "base": 0.002,
  "settings": [],
  "rates": {
   "": 0.002
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 60,
   "min": 1,
   "max": 300,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.002 per second. [duration is the most audio the model makes.]"
 },
 {
  "id": "mirelo-ai/sfx2.0/text-to-audio",
  "unit": "seconds",
  "base": 0.015,
  "settings": [
   {
    "field": "num_samples",
    "default": 2,
    "values": [
     1,
     2,
     3,
     4
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "1": 0.015,
   "2": 0.03,
   "3": 0.045,
   "4": 0.06
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 30,
   "min": 0.1,
   "max": 600,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "$0.010 per second through December 13, 2026 (33% off the standard $0.015 per second), then $0.015 per second. Billed per second of generated audio, per sample. [Introductory pricing is not applied: the standard $0.015 per second per sample is.]"
 },
 {
  "id": "mirelo-ai/sfx2.0/video-to-audio",
  "unit": "seconds",
  "base": 0.015,
  "settings": [
   {
    "field": "num_samples",
    "default": 2,
    "values": [
     1,
     2,
     3,
     4
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "1": 0.015,
   "2": 0.03,
   "3": 0.045,
   "4": 0.06
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 10,
   "min": 1,
   "max": 600,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "$0.010 per second through December 13, 2026 (33% off the standard $0.015 per second), then $0.015 per second. Billed per second of generated audio, per sample. [Introductory pricing is not applied: the standard $0.015 per second per sample is.]"
 },
 {
  "id": "mirelo-ai/sfx2.0/video-to-video",
  "unit": "seconds",
  "base": 0.015,
  "settings": [
   {
    "field": "num_samples",
    "default": 2,
    "values": [
     1,
     2,
     3,
     4
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "1": 0.015,
   "2": 0.03,
   "3": 0.045,
   "4": 0.06
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 10,
   "min": 1,
   "max": 600,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "$0.010 per second through December 13, 2026 (33% off the standard $0.015 per second), then $0.015 per second. Billed per second of generated audio, per sample. [Introductory pricing is not applied: the standard $0.015 per second per sample is.]"
 },
 {
  "id": "mureka/api/generate/lyrics-video",
  "unit": "videos",
  "base": 0.1,
  "settings": [],
  "rates": {
   "": 0.1
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated video. Your request will cost $0.10 per lyrics video. For $1 you can generate 10 videos."
 },
 {
  "id": "mureka/api/song/stem",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "model",
    "default": "audio-separation-3",
    "values": [
     "audio-separation-1",
     "audio-separation-2",
     "audio-separation-3"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"audio-separation-1\"": 0.06,
   "\"audio-separation-2\"": 0.7,
   "\"audio-separation-3\"": 0.2
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per separated song and depends on the selected model. With audio-separation-1, your request will cost $0.06 per song; with audio-separation-3 (the default), $0.20 per song; and with audio-separation-2, $0.70 per song."
 },
 {
  "id": "mureka/v8/generate/instrumental",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.045
  },
  "per": "output",
  "count": {
   "field": "num_outputs",
   "default": 1,
   "min": 1,
   "max": 3
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated instrumental track. Your request will cost $0.045 per track, and each request returns one track. For $1 you can generate about 22 instrumental tracks. [num_outputs, its OpenAPI: 1 to 3, each billed separately.]"
 },
 {
  "id": "mureka/v8/generate/song",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "lyrics",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false": 0.3,
   "true": 0.045
  },
  "per": "output",
  "count": {
   "field": "num_outputs",
   "default": 1,
   "min": 1,
   "max": 3
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated song. When you provide lyrics, your request will cost $0.045 per song; when you provide only a prompt without lyrics, it will cost $0.30 per song. Each request returns one song. For $1 you can generate about 22 songs from your own lyrics or 3 songs from a prompt alone. [num_outputs, its OpenAPI: 1 to 3, each billed separately.]"
 },
 {
  "id": "mureka/v8/song/remix",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.2
  },
  "per": "output",
  "count": {
   "field": "num_outputs",
   "default": 1,
   "min": 1,
   "max": 3
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per remixed song. Your request will cost $0.20 per song, and each request returns one song. For $1 you can remix about 5 songs. [num_outputs, its OpenAPI: 1 to 3, each billed separately.]"
 },
 {
  "id": "mureka/v9.5/generate/instrumental",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.15
  },
  "per": "output",
  "count": {
   "field": "num_outputs",
   "default": 1,
   "min": 1,
   "max": 3
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated instrumental track. Your request will cost $0.15 per track, and each request returns one track. For $1 you can generate about 6 instrumental tracks. [num_outputs, its OpenAPI: 1 to 3, each billed separately.]"
 },
 {
  "id": "mureka/v9.5/generate/song",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "lyrics",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false": 0.5,
   "true": 0.15
  },
  "per": "output",
  "count": {
   "field": "num_outputs",
   "default": 1,
   "min": 1,
   "max": 3
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated song. When you provide lyrics, your request will cost $0.15 per song; when you provide only a prompt without lyrics, it will cost $0.50 per song. Each request returns one song. For $1 you can generate about 6 songs from your own lyrics or 2 songs from a prompt alone. [num_outputs, its OpenAPI: 1 to 3, each billed separately.]"
 },
 {
  "id": "mureka/v9.5/song/remix",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.5
  },
  "per": "output",
  "count": {
   "field": "num_outputs",
   "default": 1,
   "min": 1,
   "max": 3
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per remixed song. Your request will cost $0.50 per song, and each request returns one song. For $1 you can remix about 2 songs. [num_outputs, its OpenAPI: 1 to 3, each billed separately.]"
 },
 {
  "id": "mureka/v9/generate/instrumental",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.045
  },
  "per": "output",
  "count": {
   "field": "num_outputs",
   "default": 1,
   "min": 1,
   "max": 3
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated instrumental track. Your request will cost $0.045 per track, and each request returns one track. For $1 you can generate about 22 instrumental tracks. [num_outputs, its OpenAPI: 1 to 3, each billed separately.]"
 },
 {
  "id": "mureka/v9/generate/song",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "lyrics",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false": 0.3,
   "true": 0.045
  },
  "per": "output",
  "count": {
   "field": "num_outputs",
   "default": 1,
   "min": 1,
   "max": 3
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated song. When you provide lyrics, your request will cost $0.045 per song; when you provide only a prompt without lyrics, it will cost $0.30 per song. Each request returns one song. For $1 you can generate about 22 songs from your own lyrics or 3 songs from a prompt alone. [num_outputs, its OpenAPI: 1 to 3, each billed separately.]"
 },
 {
  "id": "pixelcut/looping-video",
  "unit": "seconds",
  "base": 0.04,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "480p",
     "768p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.04,
   "\"768p\"": 0.08,
   "\"1080p\"": 0.16
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Pricing per second of output video is $0.04 at 480p, $0.08 at 768p and $0.16 at 1080p. Motion style and audio don't change the price. For example, a 5-second loop at 1080p would cost $0.80."
 },
 {
  "id": "pixverse/v6/max/image-to-video",
  "unit": "seconds",
  "base": 0.009,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|false": 0.054,
   "\"360p\"|true": 0.081,
   "\"540p\"|false": 0.081,
   "\"540p\"|true": 0.099,
   "\"720p\"|false": 0.099,
   "\"720p\"|true": 0.135,
   "\"1080p\"|false": 0.198,
   "\"1080p\"|true": 0.252
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. For 360p, your request will cost $0.054 per second without audio and $0.081 with audio; for 540p, $0.081 without audio and $0.099 with audio; for 720p, $0.099 without audio and $0.135 with audio; and for 1080p, $0.198 without audio and $0.252 with audio. Multi-clip generation has no additional surcharge. An 8-second 1080p video with audio costs $2.016."
 },
 {
  "id": "pixverse/v6/max/text-to-video",
  "unit": "seconds",
  "base": 0.009,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "360p",
     "540p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio_switch",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"360p\"|false": 0.054,
   "\"360p\"|true": 0.081,
   "\"540p\"|false": 0.081,
   "\"540p\"|true": 0.099,
   "\"720p\"|false": 0.099,
   "\"720p\"|true": 0.135,
   "\"1080p\"|false": 0.198,
   "\"1080p\"|true": 0.252
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. For 360p, your request will cost $0.054 per second without audio and $0.081 with audio; for 540p, $0.081 without audio and $0.099 with audio; for 720p, $0.099 without audio and $0.135 with audio; and for 1080p, $0.198 without audio and $0.252 with audio. Multi-clip generation has no additional surcharge. An 8-second 1080p video with audio costs $2.016."
 },
 {
  "id": "sand-ai/magi-2/image-to-video",
  "unit": "seconds",
  "base": 0.1,
  "settings": [],
  "rates": {
   "": 0.1
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 4,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. 1080p video costs $0.10 per second. A 5-second video costs $0.50."
 },
 {
  "id": "sand-ai/magi-2/reference-to-video",
  "unit": "seconds",
  "base": 0.1,
  "settings": [],
  "rates": {
   "": 0.1
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 4,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. 1080p video costs $0.10 per second. A 5-second video costs $0.50."
 },
 {
  "id": "sand-ai/magi-2/text-to-video",
  "unit": "seconds",
  "base": 0.1,
  "settings": [],
  "rates": {
   "": 0.1
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 4,
   "max": 30,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. 1080p video costs $0.10 per second. A 5-second video costs $0.50."
 },
 {
  "id": "sonilo/v1.1/text-to-music",
  "unit": "seconds",
  "base": 0.0025,
  "settings": [
   {
    "field": "num_samples",
    "default": 1,
    "values": [
     1,
     2,
     3
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "1": 0.0025,
   "2": 0.005,
   "3": 0.0075
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 90,
   "min": 1,
   "max": 600,
   "least": 10,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.0025 per second of output and per sample."
 },
 {
  "id": "sonilo/v1.1/video-to-music",
  "unit": "seconds",
  "base": 0.009,
  "settings": [
   {
    "field": "num_samples",
    "default": 1,
    "values": [
     1,
     2,
     3
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "1": 0.009,
   "2": 0.018,
   "3": 0.027
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 1,
   "max": 600,
   "least": 10,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "values": [],
    "or_absent": true,
    "why": "left out, it scores the rest of the input video, whose length is not read here"
   }
  ],
  "quote": "Your request will cost $0.009 per second of output and per sample. [Held at a 10-second minimum per sample, as the text-to-music endpoint bills.]"
 },
 {
  "id": "sonilo/v1.1/video-to-video-music",
  "unit": "seconds",
  "base": 0.009,
  "settings": [
   {
    "field": "num_samples",
    "default": 1,
    "values": [
     1,
     2,
     3
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "1": 0.009,
   "2": 0.018,
   "3": 0.027
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": null,
   "min": 1,
   "max": 600,
   "least": 10,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "values": [],
    "or_absent": true,
    "why": "left out, it scores the rest of the input video, whose length is not read here"
   }
  ],
  "quote": "Your request will cost $0.009 per second of output and per sample. [Held at a 10-second minimum per sample, as the text-to-music endpoint bills.]"
 },
 {
  "id": "speridlabs/iris-z",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.01
  },
  "per": "output",
  "count": {
   "field": "ensemble_size",
   "default": 1,
   "min": 1,
   "max": 10
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per ensemble member. Each member costs $0.01, so a default single-member request costs $0.01 and a 10-member ensemble costs $0.10. For $1 you can run approximately 100 single-member depth estimates."
 },
 {
  "id": "speridlabs/iris-z/small",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.01
  },
  "per": "output",
  "count": {
   "field": "ensemble_size",
   "default": 1,
   "min": 1,
   "max": 10
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per ensemble member. Each member costs $0.01, so a default single-member request costs $0.01 and a 10-member ensemble costs $0.10. For $1 you can run approximately 100 single-member depth estimates."
 },
 {
  "id": "tbc/mischief-1/image-to-video",
  "unit": "seconds",
  "base": 0.005,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "480p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.005,
   "\"720p\"": 0.01
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 3,
   "max": 5,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per second of video generated. For 480p, the cost is $0.005 per second; for 720p, $0.01 per second. A 5-second video costs $0.025 at 480p or $0.05 at 720p."
 },
 {
  "id": "wan/v2.6/image-to-video",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.1,
   "\"1080p\"": 0.15
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 5,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.10 per second for 720p, $0.15 per second for 1080p."
 },
 {
  "id": "wan/v2.6/image-to-video/flash",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   },
   {
    "field": "generate_audio",
    "default": true,
    "values": [
     true
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"|true": 0.05,
   "\"1080p\"|true": 0.075
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 5,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.05 per second for 720p, $0.075 per second for 1080p. [The page states rates with audio only; generate_audio false is refused.]"
 },
 {
  "id": "wan/v2.6/reference-to-video/flash",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.1,
   "\"1080p\"": 0.15
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 5,
   "min": 5,
   "max": 10,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.10 per second for 720p, $0.15 per second for 1080p."
 },
 {
  "id": "wan/v2.6/text-to-video",
  "unit": "seconds",
  "base": 0.1,
  "settings": [
   {
    "field": "resolution",
    "default": "1080p",
    "values": [
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"720p\"": 0.1,
   "\"1080p\"": 0.15
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": "5",
   "min": 5,
   "max": 15,
   "least": null,
   "string": true
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.10 per second for 720p, $0.15 per second for 1080p."
 },
 {
  "id": "xai/grok-imagine-image/quality/edit",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "1k",
    "values": [
     "1k",
     "2k"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"1k\"": 0.05,
   "\"2k\"": 0.07
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 4
  },
  "seconds": null,
  "per_length": null,
  "extras": [
   {
    "what": "input image",
    "lists": [
     "image_urls"
    ],
    "singles": [],
    "usd": 0.01,
    "per_output": false,
    "skip_first": false
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.05 per output image for 1K and $0.07 per output image for 2K in addition to $0.01 per input image."
 },
 {
  "id": "xai/grok-imagine-image/quality/text-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "1k",
    "values": [
     "1k",
     "2k"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"1k\"": 0.05,
   "\"2k\"": 0.07
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 4
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.05 per image for 1K and $0.07 per image for 2K."
 },
 {
  "id": "xai/grok-imagine-image/v2.0/edit",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "1k",
    "values": [
     "1k",
     "2k"
    ],
    "default_unknown": false
   },
   {
    "field": "quality",
    "default": "medium",
    "values": [
     "low",
     "medium",
     "auto"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"1k\"|\"low\"": 0.04,
   "\"1k\"|\"medium\"": 0.06,
   "\"2k\"|\"low\"": 0.06,
   "\"2k\"|\"medium\"": 0.08,
   "\"1k\"|\"auto\"": 0.06,
   "\"2k\"|\"auto\"": 0.08
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 10
  },
  "seconds": null,
  "per_length": null,
  "extras": [
   {
    "what": "input image",
    "lists": [
     "image_urls"
    ],
    "singles": [],
    "usd": 0.01,
    "per_output": false,
    "skip_first": false
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.04 (low) or $0.06 (medium) per image for 1K, and $0.06 (low) or $0.08 (medium) per image for 2K, plus $0.01 per input image. [quality \"auto\" uses medium for editing, its OpenAPI.]"
 },
 {
  "id": "xai/grok-imagine-image/v2.0/text-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "1k",
    "values": [
     "1k",
     "2k"
    ],
    "default_unknown": false
   },
   {
    "field": "quality",
    "default": "medium",
    "values": [
     "low",
     "medium"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"1k\"|\"low\"": 0.04,
   "\"1k\"|\"medium\"": 0.06,
   "\"2k\"|\"low\"": 0.06,
   "\"2k\"|\"medium\"": 0.08
  },
  "per": "output",
  "count": {
   "field": "num_images",
   "default": 1,
   "min": 1,
   "max": 10
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Your request will cost $0.04 (low) or $0.06 (medium) per image for 1K, and $0.06 (low) or $0.08 (medium) per image for 2K."
 },
 {
  "id": "xai/grok-imagine-video/image-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "480p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.05,
   "\"720p\"": 0.07
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [
   {
    "what": "input image",
    "lists": [],
    "singles": [
     "image_url"
    ],
    "usd": 0.002,
    "per_output": false,
    "skip_first": false
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "A 6s 480p video will cost $0.302 ($0.05 per second of 480p video + $0.002 for image input). At an output resolution of 480p, every second costs $0.05, and at 720p, every second costs $0.07."
 },
 {
  "id": "xai/grok-imagine-video/reference-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "480p",
    "values": [
     "480p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.05,
   "\"720p\"": 0.07
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 8,
   "min": 1,
   "max": 10,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [
   {
    "what": "input image",
    "lists": [
     "reference_image_urls"
    ],
    "singles": [],
    "usd": 0.002,
    "per_output": false,
    "skip_first": false
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "A 6s 480p video will cost $0.302 ($0.05 per second of 480p video + $0.002 for image input). At an output resolution of 480p, every second costs $0.05, and at 720p, every second costs $0.07. [Held at $0.002 for each reference image.]"
 },
 {
  "id": "xai/grok-imagine-video/text-to-video",
  "unit": "seconds",
  "base": 0.05,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "480p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.05,
   "\"720p\"": 0.07
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For 6s 480p video your request will cost $0.3. At an output resolution of 480p, every second costs $0.05, and at 720p, every second costs $0.07."
 },
 {
  "id": "xai/grok-imagine-video/v1.5/image-to-video",
  "unit": "seconds",
  "base": 0.01,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.08,
   "\"720p\"": 0.14,
   "\"1080p\"": 0.25
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [
   {
    "what": "input image",
    "lists": [
     "keyframes"
    ],
    "singles": [
     "image_url",
     "end_image_url"
    ],
    "usd": 0.01,
    "per_output": false,
    "skip_first": false
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Priced per second of output video, by resolution: 480p at $0.08/sec, 720p at $0.14/sec, 1080p at $0.25/sec. A 5-second clip costs $0.40 at 480p, $0.70 at 720p, and $1.25 at 1080p. Cost scales linearly with duration. Each reference image adds $0.01 (1\u20137 supported). A reference audio clip, if provided, is included at no extra cost."
 },
 {
  "id": "xai/grok-imagine-video/v1.5/lite/image-to-video",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.02,
   "\"720p\"": 0.03,
   "\"1080p\"": 0.14
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [
   {
    "what": "input image",
    "lists": [
     "keyframes"
    ],
    "singles": [
     "image_url",
     "end_image_url"
    ],
    "usd": 0.01,
    "per_output": false,
    "skip_first": false
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Priced per second of output video and per input image, by resolution: 480p at $0.02/sec, 720p at $0.03/sec, 1080p at $0.14/sec. Each input image costs $0.01. A 5-second clip with one input image costs $0.11 at 480p, $0.16 at 720p, or $0.71 at 1080p."
 },
 {
  "id": "xai/grok-imagine-video/v1.5/lite/text-to-video",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.02,
   "\"720p\"": 0.03,
   "\"1080p\"": 0.14
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Priced per second of output video, by resolution: 480p at $0.02/sec, 720p at $0.03/sec, 1080p at $0.14/sec. A 5-second 480p clip costs $0.10; 720p costs $0.15; 1080p costs $0.70."
 },
 {
  "id": "xai/grok-imagine-video/v1.5/reference-to-video",
  "unit": "seconds",
  "base": 0.01,
  "settings": [
   {
    "field": "resolution",
    "default": "480p",
    "values": [
     "480p",
     "720p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.08,
   "\"720p\"": 0.14
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 8,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [
   {
    "what": "reference image",
    "lists": [
     "reference_image_urls"
    ],
    "singles": [],
    "usd": 0.01,
    "per_output": false,
    "skip_first": false
   }
  ],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Priced per second of output video, by resolution: 480p at $0.08/sec, 720p at $0.14/sec. A 5-second 480p clip costs $0.40; 720p costs $0.70. Cost scales linearly with duration. Each reference image adds $0.01 (1\u20137 supported). A reference audio clip, if provided, is included"
 },
 {
  "id": "xai/grok-imagine-video/v1.5/text-to-video",
  "unit": "seconds",
  "base": 0.01,
  "settings": [
   {
    "field": "resolution",
    "default": "720p",
    "values": [
     "480p",
     "720p",
     "1080p"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
   "\"480p\"": 0.08,
   "\"720p\"": 0.14,
   "\"1080p\"": 0.25
  },
  "per": "second",
  "count": null,
  "seconds": {
   "field": "duration",
   "default": 6,
   "min": 1,
   "max": 15,
   "least": null,
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Priced per second of output video, by resolution: 480p at $0.08/sec, 720p at $0.14/sec, 1080p at $0.25/sec. A 5-second 480p clip costs $0.40; 720p costs $0.70. Cost scales linearly with duration. No input images or references, so no per-image charges apply."
 },
 {
  "id": "krea/v2/large/image-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_style_references",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false": 0.06,
   "true": 0.065
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every image you generate, you will be charged $0.060 (image-to-image) or $0.065 (using image_style_references)."
 },
 {
  "id": "krea/v2/medium/image-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_style_references",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false": 0.03,
   "true": 0.035
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every image you generate, you will be charged $0.030 (image-to-image) or $0.035 (using image_style_references)."
 },
 {
  "id": "krea/v2/medium/turbo/image-to-image",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "image_style_references",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false": 0.015,
   "true": 0.0175
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "For every image you generate, you will be charged $0.015 (image-to-image) or $0.0175 (using image_style_references)."
 },
 {
  "id": "mureka/v9.6/generate/song",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "lyrics",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false": 0.5,
   "true": 0.15
  },
  "per": "output",
  "count": {
   "field": "num_outputs",
   "default": 1,
   "min": 1,
   "max": 3
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated song. Each song costs $0.15 when you provide lyrics or $0.50 when you provide only a prompt. Generating 2 songs costs $0.30 with your own lyrics or $1.00 from a prompt alone."
 },
 {
  "id": "mureka/v9.6/generate/instrumental",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.15
  },
  "per": "output",
  "count": {
   "field": "num_outputs",
   "default": 1,
   "min": 1,
   "max": 3
  },
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated instrumental track. Each track costs $0.15. Generating 2 tracks costs $0.30. For $1, you can generate 6 instrumental tracks."
 },
 {
  "id": "mureka/v9.6/generate/song/stream",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "lyrics",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false": 0.5,
   "true": 0.15
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated song. Each song costs $0.15 when you provide lyrics or $0.50 when you provide only a prompt. Each request streams 1 song. For $1, you can stream 6 songs with your own lyrics or 2 songs from prompts alone."
 },
 {
  "id": "mureka/v9.6/stream",
  "unit": "units",
  "base": 1,
  "settings": [
   {
    "field": "lyrics",
    "default": false,
    "values": [
     false,
     true
    ],
    "default_unknown": false,
    "present": true
   }
  ],
  "rates": {
   "false": 0.5,
   "true": 0.15
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated song. Each song costs $0.15 when you provide lyrics or $0.50 when you provide only a prompt. Each request streams 1 song. For $1, you can stream 6 songs with your own lyrics or 2 songs from prompts alone."
 },
 {
  "id": "mureka/v9.6/generate/instrumental/stream",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.15
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated instrumental track. Each track costs $0.15. Each request streams 1 track. For $1, you can generate 6 instrumental tracks."
 }
];
