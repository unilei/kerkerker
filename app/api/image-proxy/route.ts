import { NextRequest, NextResponse } from 'next/server';

import {
  assertSafeOutboundUrl,
  UnsafeOutboundUrlError,
} from '@/lib/url-security';

// 代理池配置
const PROXY_POOL = [
  {
    name: 'wsrv.nl',
    url: (imgUrl: string) => `https://images.weserv.nl/?url=${encodeURIComponent(imgUrl)}&output=webp&q=85`,
    timeout: 8000,
  },
  {
    name: 'wsrv.nl',
    url: (imgUrl: string) => `https://images.weserv.nl/?url=${encodeURIComponent(imgUrl)}&output=webp&q=100`,
    timeout: 8000,
  } 
];

// 延迟函数
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 使用代理池获取图片
 * 策略：依次尝试代理池中的所有代理，快速失败，提高效率
 */
async function fetchImageWithProxy(url: string): Promise<Response> {
  
  const fastProxies = PROXY_POOL.slice(0, 2);
  
  const fastPromises = fastProxies.map(async (proxy) => {
    try {
      const proxyUrl = proxy.url(url);
      const response = await fetch(proxyUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        },
        signal: AbortSignal.timeout(proxy.timeout),
      });

      if (response.ok) {
        console.log(`✓ ${proxy.name} 成功`);
        return response;
      }
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      console.log(`✗ ${proxy.name} 失败`);
      throw error;
    }
  });

  // 使用 Promise.any，只要有一个成功就返回
  try {
    return await Promise.any(fastPromises);
  } catch {
    console.log('⚠ 前2个代理都失败，尝试剩余代理...');
  }

  // 策略 2: 如果前2个都失败，依次尝试剩余代理
  const remainingProxies = PROXY_POOL.slice(2);
  for (const proxy of remainingProxies) {
    try {
      const proxyUrl = proxy.url(url);
      
      const response = await fetch(proxyUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        },
        signal: AbortSignal.timeout(proxy.timeout),
      });

      if (response.ok) {
        console.log(`✓ ${proxy.name} 成功`);
        return response;
      }
    } catch {
      console.log(`✗ ${proxy.name} 失败`);
    }
    
    await delay(500); // 短暂延迟
  }

  // 策略 3: 所有代理都失败，尝试直接访问
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
      'Referer': 'https://movie.douban.com/',
    },
    signal: AbortSignal.timeout(10000),
  });

  if (response.ok) {
    return response;
  }

  throw new Error('所有获取方式都失败');
}

export async function GET(request: NextRequest) {
  try {
    let url = request.nextUrl.searchParams.get('url');
    
    if (!url) {
      return NextResponse.json({ error: 'URL parameter is required' }, { status: 400 });
    }

    // Intercept the NXDOMAIN cover host before DNS/SSRF validation:
    // __id/<id> resolves to the real cover, legacy hashed paths 404.
    let requestedUrl: URL | null = null;
    try {
      requestedUrl = new URL(url);
    } catch {
      requestedUrl = null;
    }
    if (requestedUrl?.hostname === 'douban-images.aipan.me') {
      const rawId = requestedUrl.pathname.startsWith('/__id/')
        ? requestedUrl.pathname.slice('/__id/'.length)
        : '';
      const id = rawId.endsWith('/') ? rawId.slice(0, -1) : rawId;
      const isNumericId =
        id.length > 0 && [...id].every((ch) => ch >= '0' && ch <= '9');
      const realCover = isNumericId ? await resolveDoubanCover(id) : null;
      if (!realCover) {
        return NextResponse.json({ error: 'Cover not found' }, { status: 404 });
      }
      url = realCover;
    }

    const safeUrl = await assertSafeOutboundUrl(url);

    // 使用代理池获取图片
    const response = await fetchImageWithProxy(safeUrl.toString());
    
    const imageBuffer = await response.arrayBuffer();
    const contentType = response.headers.get('content-type') || 'image/jpeg';

    return new NextResponse(imageBuffer, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
    });
  } catch (error) {
    if (error instanceof UnsafeOutboundUrlError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }

    console.error('Image proxy error:', error);
    return NextResponse.json({ error: 'Failed to fetch image' }, { status: 500 });
  }
}

// douban-images.aipan.me is NXDOMAIN in public DNS, so covers on that
// host can never be fetched directly. douban-service rewrites them to
// __id/<subject id>; resolve the real doubanio cover by id here.
const DOUBAN_BROWSER_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

function isDoubanioCoverUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const { hostname } = new URL(value);
    return hostname === 'doubanio.com' || hostname.endsWith('.doubanio.com');
  } catch {
    return false;
  }
}

function pickDoubanCover(record: Record<string, unknown>): string | null {
  const pic = record.pic as Record<string, unknown> | undefined;
  const images = record.images as Record<string, unknown> | undefined;
  const candidates = [
    pic?.large,
    pic?.normal,
    record.cover_url,
    record.cover,
    images?.large,
    images?.medium,
  ];
  for (const candidate of candidates) {
    if (isDoubanioCoverUrl(candidate)) return candidate;
  }
  return null;
}

function findDoubanCoverDeep(value: unknown): string | null {
  if (typeof value === 'string') {
    return isDoubanioCoverUrl(value) && /\/view\/(photo|subject)\//.test(value)
      ? value
      : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findDoubanCoverDeep(item);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      const found = findDoubanCoverDeep(item);
      if (found) return found;
    }
  }
  return null;
}

async function resolveDoubanCover(id: string): Promise<string | null> {
  try {
    const response = await fetch(
      `https://m.douban.com/rexxar/api/v2/movie/${id}`,
      {
        headers: {
          'User-Agent': DOUBAN_BROWSER_UA,
          Referer: 'https://m.douban.com/',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!response.ok) return null;
    const data: unknown = await response.json();
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const picked = pickDoubanCover(data as Record<string, unknown>);
      if (picked) return picked;
    }
    return findDoubanCoverDeep(data);
  } catch {
    return null;
  }
}
