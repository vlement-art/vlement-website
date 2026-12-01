import { defineCollection, z } from 'astro:content';

// Every artwork is one Markdown file in src/content/artworks/.
// The filename (minus .md) becomes the URL slug, e.g. sad-bunny.md -> /work/sad-bunny
// The Markdown body (below the --- frontmatter ---) is the full description
// shown on the artwork page; `summary` is used on cards.
const artworks = defineCollection({
  type: 'content',
  schema: z.object({
    title: z.string(),
    year: z.number().int().optional(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    medium: z.string(),
    dimensions: z.string().default(''),
    category: z.string(),
    collection: z.string(),
    summary: z.string(),
    seoDescription: z.string().optional(),
    // Path relative to /public, e.g. /images/artwork/sad-bunny.webp
    image: z.string(),
    imageZoom: z.string().optional(),
    imageLabel: z.enum(['detail', 'room', 'other']).optional(),
    imageCaption: z.string().optional(),
    images: z.array(z.object({
      src: z.string(),
      zoomSrc: z.string().optional(),
      alt: z.string(),
      label: z.enum(['detail', 'room', 'other']),
      caption: z.string().optional(),
    })).max(7).optional(),
    // Path relative to /public, e.g. /images/thumbnails/sad-bunny.webp
    thumbnail: z.string(),
    // Optional high-resolution files offered for download in each orientation.
    portraitDownload: z.string().optional(),
    landscapeDownload: z.string().optional(),
    altText: z.string(),
    featured: z.boolean().default(false),
    available: z.boolean().default(true),
    price: z.union([z.string(), z.number()]).optional(),
    editionType: z.enum(['original', 'limited', 'open']).optional(),
    editionSize: z.number().int().positive().optional(),
    edition: z.string().optional(),
    support: z.string().optional(),
    printDate: z.string().optional(),
    signed: z.boolean().optional(),
    story: z.string().optional(),
    displayOrder: z.number().int().default(0),
  }),
});

export const collections = { artworks };
