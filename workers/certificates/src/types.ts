export interface Env {
  DB: D1Database;
  CERTIFICATE_FILES: R2Bucket;
  VERIFY_LIMITER: RateLimit;
  ALLOWED_GITHUB_USER_ID?: string;
  ALLOWED_ORIGIN: string;
  ARTWORK_REPOSITORY: string;
  SELLER_NAME?: string;
  SELLER_WEBSITE?: string;
  SELLER_EMAIL?: string;
  SELLER_ADDRESS?: string;
  RESEND_API_KEY?: string;
  MOLLIE_API_KEY?: string;
  RECEIPT_FROM_ADDRESS?: string;
  RECEIPT_REPLY_TO?: string;
}

export interface ArtworkSnapshot {
  slug: string;
  title: string;
  year: number;
  medium: string;
  support?: string;
  dimensions: string;
  editionType?: 'original' | 'limited' | 'open';
  editionSize?: number;
  printDate?: string;
  signed?: boolean;
  image: string;
  altText?: string;
}

export interface IssueRequest {
  artwork: ArtworkSnapshot;
  certificateType: CertificateType;
  editionNumber?: number;
  editionSize?: number;
  nfcTagUid?: string;
  nfcTagPlacement?: string;
}

export type CertificateType = 'original' | 'limited_edition' | 'open_edition';
