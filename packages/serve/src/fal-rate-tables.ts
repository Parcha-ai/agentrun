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
     "square_hd",
     "square",
     "portrait_4_3",
     "portrait_16_9",
     "landscape_4_3",
     "landscape_16_9"
    ],
    "default_unknown": true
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
  "refuse_when": [
   {
    "field": "image_size",
    "values": [],
    "or_absent": true,
    "why": "no image_size: output size follows the input image, so the 1K/2K tier is unknown"
   }
  ],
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
     "auto_1K",
     "auto_1.5K",
     "auto_2K"
    ],
    "default_unknown": false
   }
  ],
  "rates": {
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
  "refuse_when": [
   {
    "field": "image_size",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\" (the default) takes the tier from the input image area (<= 2,610,000 px -> $0.03, above -> $0.0405)"
   }
  ],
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
  "id": "fal-ai/kandinsky6-pro/image-to-video",
  "unit": "units",
  "base": 1,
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
  "base": 1,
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
  "base": 1,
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
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\" (the default) lets the model pick the length"
   }
  ],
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
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\" (the default) lets the model pick the length"
   }
  ],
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
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\" (the default) lets the model pick the length"
   }
  ],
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
   "string": false
  },
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [
   {
    "field": "duration",
    "values": [
     "auto"
    ],
    "or_absent": true,
    "why": "\"auto\" (the default) lets the model pick the length"
   }
  ],
  "quote": "Your request will cost $0.12 per second for 720p or $0.17 per second for 1080p."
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
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated instrumental track. Your request will cost $0.045 per track, and each request returns one track. For $1 you can generate about 22 instrumental tracks."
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
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated song. When you provide lyrics, your request will cost $0.045 per song; when you provide only a prompt without lyrics, it will cost $0.30 per song. Each request returns one song. For $1 you can generate about 22 songs from your own lyrics or 3 songs from a prompt alone."
 },
 {
  "id": "mureka/v8/song/remix",
  "unit": "units",
  "base": 1,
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
  "quote": "Billing is calculated per remixed song. Your request will cost $0.20 per song, and each request returns one song. For $1 you can remix about 5 songs."
 },
 {
  "id": "mureka/v9.5/generate/instrumental",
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
  "quote": "Billing is calculated per generated instrumental track. Your request will cost $0.15 per track, and each request returns one track. For $1 you can generate about 6 instrumental tracks."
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
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated song. When you provide lyrics, your request will cost $0.15 per song; when you provide only a prompt without lyrics, it will cost $0.50 per song. Each request returns one song. For $1 you can generate about 6 songs from your own lyrics or 2 songs from a prompt alone."
 },
 {
  "id": "mureka/v9.5/song/remix",
  "unit": "units",
  "base": 1,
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
  "quote": "Billing is calculated per remixed song. Your request will cost $0.50 per song, and each request returns one song. For $1 you can remix about 2 songs."
 },
 {
  "id": "mureka/v9/generate/instrumental",
  "unit": "units",
  "base": 1,
  "settings": [],
  "rates": {
   "": 0.045
  },
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated instrumental track. Your request will cost $0.045 per track, and each request returns one track. For $1 you can generate about 22 instrumental tracks."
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
  "per": "job",
  "count": null,
  "seconds": null,
  "per_length": null,
  "extras": [],
  "fixed_usd": 0,
  "refuse_when": [],
  "quote": "Billing is calculated per generated song. When you provide lyrics, your request will cost $0.045 per song; when you provide only a prompt without lyrics, it will cost $0.30 per song. Each request returns one song. For $1 you can generate about 22 songs from your own lyrics or 3 songs from a prompt alone."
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
  "quote": "Your request will cost $0.04 (low) or $0.06 (medium) per image for 1K, and $0.06 (low) or $0.08 (medium) per image for 2K, plus $0.01 per input image."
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
 }
];
