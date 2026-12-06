// Official Cloudflare IPv4 CIDR ranges (https://www.cloudflare.com/ips-v4)
const CLOUDFLARE_IPV4_CIDRS = [
  ["173.245.48.0", 20],
  ["103.21.244.0", 22],
  ["103.22.200.0", 22],
  ["103.31.4.0", 22],
  ["141.101.64.0", 18],
  ["108.162.192.0", 18],
  ["190.93.240.0", 20],
  ["188.114.96.0", 20],
  ["197.234.240.0", 22],
  ["198.41.128.0", 17],
  ["162.158.0.0", 15],
  ["104.16.0.0", 13],
  ["104.24.0.0", 14],
  ["172.64.0.0", 13],
  ["131.0.72.0", 22],
];

function ipv4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (let i = 0; i < 4; i++) {
    const octet = Number(parts[i]);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    num = (num << 8) | octet;
  }
  return num >>> 0;
}

const PARSED_CF_RANGES = CLOUDFLARE_IPV4_CIDRS.map(([base, bits]) => {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return { net: (ipv4ToInt(base) & mask) >>> 0, mask };
});

export function normalizeClientIp(ip = "") {
  if (!ip) return "";
  let clean = String(ip).trim();
  if (clean.startsWith("::ffff:")) clean = clean.slice(7);
  return clean;
}

export function isPrivateOrLoopbackIp(ip = "") {
  return (
    !ip ||
    ip === "127.0.0.1" ||
    ip === "::1" ||
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip) ||
    ip.startsWith("169.254.")
  );
}

export function isCloudflareEdgeIp(ip = "") {
  const ipInt = ipv4ToInt(normalizeClientIp(ip));
  if (ipInt === null) return false;
  for (const range of PARSED_CF_RANGES) {
    if (((ipInt & range.mask) >>> 0) === range.net) return true;
  }
  return false;
}

/**
 * Shared Anti-Spoofing Client IP Extractor:
 * - External direct TCP connection: socket remoteAddress is ground truth
 * - Behind Nginx/proxy: uses X-Real-IP or rightmost non-private X-Forwarded-For IP
 * - Cloudflare CF-Connecting-IP is trusted ONLY if upstream proxy peer is a verified Cloudflare CIDR
 */
export function extractTrustedClientIp(req) {
  const clusterSecret = process.env.CLUSTER_INTERNAL_SECRET;
  if (
    clusterSecret &&
    req.headers?.["x-cluster-secret"] === clusterSecret &&
    req.headers?.["x-cluster-client-ip"]
  ) {
    return normalizeClientIp(req.headers["x-cluster-client-ip"]);
  }

  const rawDirect =
    req.socket?.remoteAddress ||
    req.connection?.remoteAddress ||
    req.connection?.socket?.remoteAddress ||
    "";
  const cleanDirect = normalizeClientIp(rawDirect);

  if (!isPrivateOrLoopbackIp(cleanDirect) && rawDirect) {
    if (isCloudflareEdgeIp(cleanDirect) && req.headers["cf-connecting-ip"]) {
      return normalizeClientIp(req.headers["cf-connecting-ip"]);
    }
    return cleanDirect;
  }

  const xRealIp = normalizeClientIp(req.headers["x-real-ip"] || "");
  let rightmostPublicXff = "";
  const xff = req.headers["x-forwarded-for"];
  if (xff) {
    const parts = String(xff)
      .split(",")
      .map((p) => normalizeClientIp(p))
      .filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i--) {
      if (!isPrivateOrLoopbackIp(parts[i])) {
        rightmostPublicXff = parts[i];
        break;
      }
    }
  }

  const proxyPeerIp = xRealIp || rightmostPublicXff;
  if (isCloudflareEdgeIp(proxyPeerIp) && req.headers["cf-connecting-ip"]) {
    return normalizeClientIp(req.headers["cf-connecting-ip"]);
  }

  if (xRealIp) return xRealIp;
  if (rightmostPublicXff) return rightmostPublicXff;
  return cleanDirect || "127.0.0.1";
}
