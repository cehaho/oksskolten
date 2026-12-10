import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockFlareSolverr = vi.fn()

vi.mock('./flaresolverr.js', () => ({
  fetchViaFlareSolverr: (url: string) => mockFlareSolverr(url),
}))

import { fetchRedditPostContent, fetchRedditJson, fetchRedditFeedItems, redditFeedJsonUrl, redditJsonUrl, isRemovedRedditPost, redditImageLinksToMarkdown, _resetRedditOauthForTests } from './reddit.js'

const mockFetch = vi.fn()

function postPayload(data: Record<string, unknown>) {
  return [
    { data: { children: [{ kind: 't3', data }] } },
    { data: { children: [] } },
  ]
}

beforeEach(() => {
  mockFetch.mockReset()
  mockFlareSolverr.mockReset()
  mockFlareSolverr.mockResolvedValue(null)
  _resetRedditOauthForTests()
  vi.stubGlobal('fetch', mockFetch)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('redditJsonUrl', () => {
  it('is null for non-post URLs', () => {
    expect(redditJsonUrl('https://www.reddit.com/r/ollama/')).toBeNull()
    expect(redditJsonUrl('https://example.com/a')).toBeNull()
  })
})

describe('redditImageLinksToMarkdown', () => {
  it('turns a bare reddit image URL into an image', () => {
    expect(redditImageLinksToMarkdown('look at https://preview.redd.it/abc.png?width=640&format=png&s=1f2e'))
      .toBe('look at ![](https://preview.redd.it/abc.png?width=640&format=png&s=1f2e)')
    expect(redditImageLinksToMarkdown('https://i.redd.it/xyz.jpg'))
      .toBe('![](https://i.redd.it/xyz.jpg)')
  })

  it('keeps trailing sentence punctuation out of the URL', () => {
    expect(redditImageLinksToMarkdown('see https://i.redd.it/xyz.jpg.'))
      .toBe('see ![](https://i.redd.it/xyz.jpg).')
  })

  it('turns a linked reddit image into an image, keeping the caption', () => {
    expect(redditImageLinksToMarkdown('[screenshot](https://preview.redd.it/abc.png?s=1)'))
      .toBe('![screenshot](https://preview.redd.it/abc.png?s=1)')
  })

  it('leaves existing images, autolinks, and other hosts alone', () => {
    const image = '![alt](https://preview.redd.it/abc.png?s=1)'
    expect(redditImageLinksToMarkdown(image)).toBe(image)
    const autolink = '<https://i.redd.it/xyz.jpg>'
    expect(redditImageLinksToMarkdown(autolink)).toBe(autolink)
    const other = 'see [here](https://example.com/a.png) and https://example.com/b'
    expect(redditImageLinksToMarkdown(other)).toBe(other)
  })
})

describe('fetchRedditPostContent', () => {
  it('returns the selftext as markdown with title, excerpt, and preview image', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(postPayload({
        title: 'My post',
        selftext: 'Hello **world**',
        preview: { images: [{ source: { url: 'https://preview.redd.it/x.jpg?width=640&amp;s=abc' } }] },
      })),
    })

    const content = await fetchRedditPostContent('https://www.reddit.com/r/ollama/comments/abc/my_post/')
    expect(content).toEqual({
      fullText: 'Hello **world**',
      title: 'My post',
      ogImage: 'https://preview.redd.it/x.jpg?width=640&s=abc',
      excerpt: expect.any(String),
      linkUrl: null,
    })
  })

  it('uses the crossposted parent selftext when the outer post has none', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(postPayload({
        title: 'Crosspost title',
        selftext: '',
        crosspost_parent_list: [{
          selftext: 'Original body text',
          subreddit_name_prefixed: 'r/OpenaiCodex',
        }],
      })),
    })

    const content = await fetchRedditPostContent('https://www.reddit.com/r/ollama/comments/abc/xpost/')
    expect(content?.fullText).toBe('> Crossposted from r/OpenaiCodex\n\nOriginal body text')
    expect(content?.title).toBe('Crosspost title')
  })

  it('renders inline image links as images and uses the first as thumbnail', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(postPayload({
        title: 'Image post',
        selftext: 'Before\n\nhttps://preview.redd.it/pic.png?width=640&s=abc\n\nAfter',
      })),
    })

    const content = await fetchRedditPostContent('https://www.reddit.com/r/ollama/comments/abc/img/')
    expect(content?.fullText).toBe('Before\n\n![](https://preview.redd.it/pic.png?width=640&s=abc)\n\nAfter')
    // No `preview` on the post — the thumbnail falls back to the body image
    expect(content?.ogImage).toBe('https://preview.redd.it/pic.png?width=640&s=abc')
    // The excerpt strips the image instead of quoting the signed URL
    expect(content?.excerpt).toBe('Before After')
  })

  it('hands back the destination and a stub body for a link post', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(postPayload({
        title: 'Link post',
        selftext: '',
        author: 'ryanmerket',
        subreddit_name_prefixed: 'r/RuntimeWire',
        url_overridden_by_dest: 'https://runtimewire.com/formas-cartesian',
        preview: { images: [{ source: { url: 'https://preview.redd.it/card.jpg?s=abc' } }] },
      })),
    })

    const content = await fetchRedditPostContent('https://www.reddit.com/r/RuntimeWire/comments/abc/link/')
    expect(content?.linkUrl).toBe('https://runtimewire.com/formas-cartesian')
    expect(content?.ogImage).toBe('https://preview.redd.it/card.jpg?s=abc')
    expect(content?.fullText).toBe(
      '![](https://preview.redd.it/card.jpg?s=abc)\n\n'
      + '[runtimewire.com](https://runtimewire.com/formas-cartesian)\n\n'
      + '_Posted in r/RuntimeWire by u/ryanmerket_',
    )
  })

  it('takes the destination from the parent of a crossposted link post', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(postPayload({
        title: 'Crossposted link',
        selftext: '',
        url_overridden_by_dest: 'https://www.reddit.com/r/other/comments/xyz/original/',
        crosspost_parent_list: [{ selftext: '', url_overridden_by_dest: 'https://example.com/article' }],
      })),
    })

    const content = await fetchRedditPostContent('https://www.reddit.com/r/ollama/comments/abc/xlink/')
    expect(content?.linkUrl).toBe('https://example.com/article')
  })

  it('has no destination to follow for a reddit-hosted image post', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(postPayload({
        title: 'Image post',
        selftext: '',
        url_overridden_by_dest: 'https://i.redd.it/pic.jpg',
        preview: { images: [{ source: { url: 'https://preview.redd.it/pic.jpg?s=abc' } }] },
      })),
    })

    const content = await fetchRedditPostContent('https://www.reddit.com/r/ollama/comments/abc/pic/')
    expect(content?.linkUrl).toBeNull()
    expect(content?.fullText).toBe('![](https://preview.redd.it/pic.jpg?s=abc)')
  })

  it('returns null for a post with no text, image or outbound link', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(postPayload({
        title: 'Empty post',
        selftext: '',
        url: 'https://www.reddit.com/r/ollama/comments/abc/empty/',
      })),
    })

    expect(await fetchRedditPostContent('https://www.reddit.com/r/ollama/comments/abc/empty/')).toBeNull()
  })

  it('returns null without fetching for non-reddit URLs', async () => {
    expect(await fetchRedditPostContent('https://example.com/article')).toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns null when reddit and FlareSolverr are unavailable', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 403 })
    expect(await fetchRedditPostContent('https://www.reddit.com/r/ollama/comments/abc/post/')).toBeNull()
    expect(mockFlareSolverr).toHaveBeenCalled()
  })
})

describe('fetchRedditJson via OAuth', () => {
  const jsonUrl = 'https://www.reddit.com/r/ollama/comments/abc/post.json?raw_json=1&sort=top&limit=50&depth=2'

  beforeEach(() => {
    vi.stubEnv('REDDIT_CLIENT_ID', 'client-id')
    vi.stubEnv('REDDIT_CLIENT_SECRET', 'client-secret')
  })

  it('uses the official API with a client_credentials token when configured', async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes('/api/v1/access_token')) {
        expect((init?.headers as Record<string, string>).Authorization.startsWith('Basic ')).toBe(true)
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ access_token: 'tok', expires_in: 3600 }) })
      }
      if (String(url).startsWith('https://oauth.reddit.com/')) {
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok')
        return Promise.resolve({ ok: true, json: () => Promise.resolve([{ data: { children: [] } }]) })
      }
      return Promise.resolve({ ok: false, status: 403 })
    })

    const payload = await fetchRedditJson(jsonUrl)
    expect(payload).toEqual([{ data: { children: [] } }])
    // Direct anonymous attempts were never needed
    expect(mockFetch.mock.calls.filter(c => String(c[0]).startsWith('https://www.reddit.com/r/'))).toHaveLength(0)
  })

  it('caches the token across calls', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (String(url).includes('/api/v1/access_token')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ access_token: 'tok', expires_in: 3600 }) })
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) })
    })

    await fetchRedditJson(jsonUrl)
    await fetchRedditJson(jsonUrl)
    expect(mockFetch.mock.calls.filter(c => String(c[0]).includes('/api/v1/access_token'))).toHaveLength(1)
  })

  it('uses an anonymous Android-app OAuth token when no credentials are set', async () => {
    vi.stubEnv('REDDIT_CLIENT_ID', '')
    vi.stubEnv('REDDIT_CLIENT_SECRET', '')
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes('/auth/v2/oauth/access-token/loid')) {
        expect((init?.headers as Record<string, string>).Authorization.startsWith('Basic ')).toBe(true)
        return Promise.resolve({
          ok: true,
          headers: new Headers({ 'x-reddit-loid': 'loid1', 'x-reddit-session': 'sess1' }),
          json: () => Promise.resolve({ access_token: 'android-tok', expires_in: 86400 }),
        })
      }
      if (String(url).startsWith('https://oauth.reddit.com/')) {
        const headers = init?.headers as Record<string, string>
        expect(headers.Authorization).toBe('Bearer android-tok')
        expect(headers['x-reddit-loid']).toBe('loid1')
        return Promise.resolve({ ok: true, json: () => Promise.resolve([{ data: { children: [] } }]) })
      }
      return Promise.resolve({ ok: false, status: 403 })
    })

    const payload = await fetchRedditJson(jsonUrl)
    expect(payload).toEqual([{ data: { children: [] } }])
    // No anonymous www.reddit.com/r/ requests were needed
    expect(mockFetch.mock.calls.filter(c => String(c[0]).startsWith('https://www.reddit.com/r/'))).toHaveLength(0)
  })

  it('tries the session cookie first in the anonymous ladder when REDDIT_COOKIE is set', async () => {
    vi.stubEnv('REDDIT_CLIENT_ID', '')
    vi.stubEnv('REDDIT_CLIENT_SECRET', '')
    vi.stubEnv('REDDIT_COOKIE', 'reddit_session=abc')
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      if (String(url).startsWith('https://www.reddit.com/r/') && headers.Cookie === 'reddit_session=abc') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([{ data: { children: [] } }]) })
      }
      return Promise.resolve({ ok: false, status: 403 })
    })

    const payload = await fetchRedditJson(jsonUrl)
    expect(payload).toEqual([{ data: { children: [] } }])
    // Exactly one request carried the session cookie, and it succeeded
    const cookieCalls = mockFetch.mock.calls.filter(c => (c[1]?.headers as Record<string, string>)?.Cookie === 'reddit_session=abc')
    expect(cookieCalls).toHaveLength(1)
  })

  it('falls back to the anonymous ladder when the token request fails', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (String(url).includes('/api/v1/access_token')) {
        return Promise.resolve({ ok: false, status: 401 })
      }
      if (String(url).startsWith('https://www.reddit.com/r/')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([{ data: { children: [] } }]) })
      }
      return Promise.resolve({ ok: false, status: 403 })
    })

    const payload = await fetchRedditJson(jsonUrl)
    expect(payload).toEqual([{ data: { children: [] } }])
  })
})

describe('redditFeedJsonUrl', () => {
  it('maps post feeds to their JSON listing', () => {
    expect(redditFeedJsonUrl('https://www.reddit.com/r/ollama/new/.rss')).toBe('https://www.reddit.com/r/ollama/new.json?raw_json=1')
    expect(redditFeedJsonUrl('https://old.reddit.com/r/ollama.rss')).toBe('https://www.reddit.com/r/ollama.json?raw_json=1')
    expect(redditFeedJsonUrl('https://www.reddit.com/user/me/m/multi/new/.rss?limit=50')).toBe('https://www.reddit.com/user/me/m/multi/new.json?limit=50&raw_json=1')
    expect(redditFeedJsonUrl('https://www.reddit.com/.rss')).toBe('https://www.reddit.com/.json?raw_json=1')
  })

  it('keeps the query of a search feed', () => {
    expect(redditFeedJsonUrl('https://www.reddit.com/search.rss?q=%22text-to-CAD%22+OR+%22AI+CAD%22&sort=new'))
      .toBe('https://www.reddit.com/search.json?q=%22text-to-CAD%22+OR+%22AI+CAD%22&sort=new&raw_json=1')
  })

  it('returns null for comment feeds and non-feed URLs', () => {
    expect(redditFeedJsonUrl('https://www.reddit.com/r/ollama/comments/abc/post/.rss')).toBeNull()
    expect(redditFeedJsonUrl('https://www.reddit.com/r/ollama/comments.rss')).toBeNull()
    expect(redditFeedJsonUrl('https://www.reddit.com/r/ollama/new/')).toBeNull()
    expect(redditFeedJsonUrl('https://example.com/feed.rss')).toBeNull()
    expect(redditFeedJsonUrl('not a url')).toBeNull()
  })
})

describe('fetchRedditFeedItems', () => {
  const rssUrl = 'https://www.reddit.com/r/ollama/new/.rss'
  const listing = {
    kind: 'Listing',
    data: {
      children: [
        { kind: 't3', data: { name: 't3_abc', title: 'First', permalink: '/r/ollama/comments/abc/first/', created_utc: 1704067200, selftext_html: '<p>Body</p>' } },
        { kind: 't3', data: { name: 't3_def', title: 'Link post', permalink: '/r/ollama/comments/def/link_post/', created_utc: 1704153600, selftext_html: null } },
        { kind: 't1', data: { name: 't1_zzz', permalink: '/r/ollama/comments/abc/first/zzz/' } },
      ],
    },
  }

  function mockOauth(listingResponse: unknown) {
    mockFetch.mockImplementation((url: string) => {
      if (String(url).includes('/api/v1/access_token')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ access_token: 'tok', expires_in: 3600 }) })
      }
      if (String(url).startsWith('https://oauth.reddit.com/')) return Promise.resolve(listingResponse)
      return Promise.resolve({ ok: false, status: 403 })
    })
  }

  beforeEach(() => {
    vi.stubEnv('REDDIT_CLIENT_ID', 'client-id')
    vi.stubEnv('REDDIT_CLIENT_SECRET', 'client-secret')
  })

  it('builds items matching the Atom entries from the OAuth listing', async () => {
    mockOauth({ ok: true, json: () => Promise.resolve(listing) })

    const items = await fetchRedditFeedItems(rssUrl)
    expect(items).toEqual([
      { title: 'First', url: 'https://www.reddit.com/r/ollama/comments/abc/first/', published_at: '2024-01-01T00:00:00.000Z', excerpt: '<p>Body</p>', guid: 't3_abc' },
      { title: 'Link post', url: 'https://www.reddit.com/r/ollama/comments/def/link_post/', published_at: '2024-01-02T00:00:00.000Z', guid: 't3_def' },
    ])
    expect(mockFetch.mock.calls.some(c => c[0] === 'https://oauth.reddit.com/r/ollama/new.json?raw_json=1')).toBe(true)
    // The anonymous endpoints are never queried: the caller owns the RSS fallback
    expect(mockFetch.mock.calls.filter(c => String(c[0]).startsWith('https://www.reddit.com/r/'))).toHaveLength(0)
  })

  it('returns an empty list for an empty listing', async () => {
    mockOauth({ ok: true, json: () => Promise.resolve({ kind: 'Listing', data: { children: [] } }) })
    expect(await fetchRedditFeedItems(rssUrl)).toEqual([])
  })

  it('returns null when OAuth refuses the listing', async () => {
    vi.stubEnv('REDDIT_CLIENT_ID', '')
    vi.stubEnv('REDDIT_CLIENT_SECRET', '')
    mockFetch.mockResolvedValue({ ok: false, status: 429 })
    expect(await fetchRedditFeedItems(rssUrl)).toBeNull()
  })

  it('reads the listing with the session cookie when OAuth refuses it', async () => {
    vi.stubEnv('REDDIT_CLIENT_ID', '')
    vi.stubEnv('REDDIT_CLIENT_SECRET', '')
    vi.stubEnv('REDDIT_COOKIE', 'reddit_session=abc')
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      if (url === 'https://www.reddit.com/r/ollama/new.json?raw_json=1' && headers.Cookie === 'reddit_session=abc') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(listing) })
      }
      return Promise.resolve({ ok: false, status: 403 })
    })

    const items = await fetchRedditFeedItems(rssUrl)
    expect(items?.map(i => i.guid)).toEqual(['t3_abc', 't3_def'])
  })

  it('does not send the session cookie when OAuth answers', async () => {
    vi.stubEnv('REDDIT_COOKIE', 'reddit_session=abc')
    mockOauth({ ok: true, json: () => Promise.resolve(listing) })

    await fetchRedditFeedItems(rssUrl)
    expect(mockFetch.mock.calls.filter(c => (c[1]?.headers as Record<string, string>)?.Cookie)).toHaveLength(0)
  })

  it('returns null when the session cookie is refused too', async () => {
    vi.stubEnv('REDDIT_CLIENT_ID', '')
    vi.stubEnv('REDDIT_CLIENT_SECRET', '')
    vi.stubEnv('REDDIT_COOKIE', 'reddit_session=expired')
    mockFetch.mockResolvedValue({ ok: false, status: 403 })
    expect(await fetchRedditFeedItems(rssUrl)).toBeNull()
  })

  it('returns null without any request for a non-Reddit feed', async () => {
    expect(await fetchRedditFeedItems('https://example.com/feed.rss')).toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('isRemovedRedditPost', () => {
  const postUrl = 'https://www.reddit.com/r/LocalLLaMA/comments/abc123/some_post/'

  it('spots the placeholders Reddit leaves behind', () => {
    expect(isRemovedRedditPost(postUrl, '[ Removed by Reddit ]')).toBe(true)
    expect(isRemovedRedditPost(postUrl, '[removed by reddit]')).toBe(true)
    expect(isRemovedRedditPost(postUrl, '[deleted by user]')).toBe(true)
    expect(isRemovedRedditPost(postUrl, '[deleted]')).toBe(true)
  })

  it('keeps real posts, including ones that merely mention removal', () => {
    expect(isRemovedRedditPost(postUrl, 'My post was [removed] by a mod, why?')).toBe(false)
    expect(isRemovedRedditPost(postUrl, 'Removed by Reddit')).toBe(false)
    expect(isRemovedRedditPost(postUrl, 'DeepSeek V4 Pro is out')).toBe(false)
  })

  it('only applies to Reddit post URLs', () => {
    expect(isRemovedRedditPost('https://example.com/blog/post', '[ Removed by Reddit ]')).toBe(false)
    expect(isRemovedRedditPost('https://www.reddit.com/r/LocalLLaMA/', '[ Removed by Reddit ]')).toBe(false)
  })
})
