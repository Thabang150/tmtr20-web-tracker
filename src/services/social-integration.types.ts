export type SocialPlatform = 'instagram' | 'youtube' | 'facebook';

export type SocialAuthorizationUrl = {
  url: string;
  state: string;
};

export type SocialCredentials = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: Date;
  grantedPermissions?: string[];
};

export type SocialAccountProfile = {
  platformAccountId: string;
  accountName?: string;
  username?: string;
  accountType?: string;
  accountCategory?: string;
  profileImageUrl?: string;
  publicMetrics?: SocialMetric[];
};

export type SocialMetric = {
  name: string;
  value: number;
  unit?: string;
  periodStart?: Date;
  periodEnd?: Date;
  granularity?: string;
  providerIdentifier: string;
};

export type SocialMediaItem = {
  platformMediaId: string;
  mediaType?: string;
  mediaProductType?: string;
  permalink?: string;
  caption?: string;
  timestamp?: Date;
};

export interface SocialPlatformAdapter {
  platform: SocialPlatform;
  createAuthorizationUrl(workspaceId: string, userId: string): Promise<SocialAuthorizationUrl>;
  exchangeCode(code: string): Promise<SocialCredentials>;
  refreshCredentials(credentials: SocialCredentials): Promise<SocialCredentials>;
  identifyAccount(credentials: SocialCredentials): Promise<SocialAccountProfile>;
  getAccountMetrics(credentials: SocialCredentials, accountId: string): Promise<SocialMetric[]>;
  getMedia?(credentials: SocialCredentials, accountId: string): Promise<SocialMediaItem[]>;
  getMediaMetrics?(credentials: SocialCredentials, mediaId: string, mediaProductType?: string): Promise<SocialMetric[]>;
  revoke(credentials: SocialCredentials): Promise<void>;
  normalizeError(error: unknown): { code: string; retryable: boolean };
}
