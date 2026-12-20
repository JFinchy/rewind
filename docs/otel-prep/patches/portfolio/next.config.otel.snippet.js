/**
 * Merge into `/Users/jacobfinch/orca/portfolio/next.config.js`.
 *
 * Preserves existing `serverExternalPackages` and `images` config while adding
 * a dev-only rewrite from `/otel/v1/traces` -> `http://127.0.0.1:4318/v1/traces`
 * when `REWIND_OTEL_ENABLED === '1'` and `NODE_ENV !== 'production'`.
 */

/** @type {import('next').NextConfig} */
const nextConfig = {
  serverExternalPackages: ['resend', '@react-email/render', 'html-to-text'],
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'placehold.co',
      },
    ],
    dangerouslyAllowSVG: true,
  },
  async rewrites() {
    if (
      process.env.REWIND_OTEL_ENABLED === '1' &&
      process.env.NODE_ENV !== 'production'
    ) {
      const target = (
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://127.0.0.1:4318'
      ).replace(/\/+$/, '');
      return [
        {
          source: '/otel/v1/traces',
          destination: `${target}/v1/traces`,
        },
      ];
    }
    return [];
  },
};

export default nextConfig;
