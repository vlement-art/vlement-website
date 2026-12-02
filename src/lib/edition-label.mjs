const LABELS = {
  original: '(O) Original',
  limited: '(LE) Limited Edition',
  open: '(OE) Open Edition',
};

// Single source of the edition wording. Returns '' when the type is missing.
// The size is appended for limited editions only when includeSize is true.
export function editionLabel(editionType, editionSize, includeSize = false) {
  const label = LABELS[editionType];
  if (!label) return '';
  return includeSize && editionType === 'limited' && editionSize ? `${label} · ${editionSize}` : label;
}
