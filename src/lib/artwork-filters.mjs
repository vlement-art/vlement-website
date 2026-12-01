// Gallery helpers shared by the homepage, /work and the artwork cards.

/** Edition type used by the gallery filters, or null when it can't be told. */
export function artworkFilterType(data) {
  if (['original', 'limited', 'open'].includes(data.editionType)) return data.editionType;
  const category = (data.category || '').trim().toLowerCase();
  if (['original painting', 'drawing', 'mixed media', 'collage'].includes(category)) return 'original';
  if (category === 'print') {
    if (/\blimited edition\b/i.test(data.edition || '')) return 'limited';
    if (/\bopen edition\b/i.test(data.edition || '')) return 'open';
  }
  return null;
}

/** Available works first, then the existing display order. */
export function sortForGallery(artworks) {
  return [...artworks].sort((a, b) =>
    Number(b.data.available) - Number(a.data.available) || a.data.displayOrder - b.data.displayOrder);
}
