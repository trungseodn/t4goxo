import {
  ztteam_scoreTopicMatch,
  ztteam_prioritizeCandidatesByTopic,
  ztteam_pickBestPageWithTopicPriority,
  ztteam_parseExtractTopicResult,
  ztteam_parseBatchTopicMatchResult,
  ztteam_sanitizeTopicKeywords,
  ZTTeamViralTopic,
} from './ztteam_topic_filter.util';

const VIETNAM_WAR_TOPIC: ZTTeamViralTopic = {
  topic: 'Vietnam War',
  topicVi: 'Chiến tranh Việt Nam',
  keywords: [
    'vietnam war',
    'vietnam',
    'saigon',
    'viet cong',
    'tet offensive',
    'ho chi minh trail',
    'khe sanh',
    'cu chi',
    'mekong delta',
    'fall of saigon',
    'tunnel rats',
  ],
};

describe('ztteam_topic_filter.util', () => {
  describe('ztteam_sanitizeTopicKeywords', () => {
    it('keeps specific terms and multi-word phrases while stripping generic single words', () => {
      const cleaned = ztteam_sanitizeTopicKeywords(
        ['war', 'soldier', 'history', '1968', 'Vietnam War', 'Saigon', 'Tet Offensive', 'battle', 'cu chi'],
        'Vietnam War',
      );
      expect(cleaned).toEqual(['vietnam war', 'saigon', 'tet offensive', 'cu chi']);
    });
  });

  describe('ztteam_scoreTopicMatch', () => {
    it('matches exact and semantic Vietnam War titles', () => {
      const m1 = ztteam_scoreTopicMatch(
        { title: 'The Secret Tunnel Rats of Saigon During the 1968 Tet Offensive' },
        VIETNAM_WAR_TOPIC,
      );
      expect(m1.matched).toBe(true);
      expect(m1.score).toBeGreaterThanOrEqual(80);
      expect(m1.matchedKeywords).toEqual(expect.arrayContaining(['saigon', 'tet offensive', 'tunnel rats']));
    });

    it('matches via AI topic_label even when title has no literal keyword', () => {
      const m = ztteam_scoreTopicMatch(
        {
          title: 'What Nobody Told You About This 1969 Jungle Patrol',
          topicLabel: 'Vietnam War',
          topicKeywords: ['vietnam war', 'jungle patrol'],
        },
        VIETNAM_WAR_TOPIC,
      );
      expect(m.matched).toBe(true);
      expect(m.score).toBeGreaterThanOrEqual(100);
    });

    it('does not falsely match unrelated war or history topics', () => {
      const ww2 = ztteam_scoreTopicMatch(
        {
          title: 'The Forgotten War Heroes of Normandy Beach in 1944',
          caption: 'An American soldier survived the brutal World War II battle in France.',
          topicLabel: 'World War II',
          topicKeywords: ['normandy', 'world war ii', 'd-day'],
        },
        VIETNAM_WAR_TOPIC,
      );
      expect(ww2.matched).toBe(false);
      expect(ww2.score).toBe(0);
    });
  });

  describe('ztteam_prioritizeCandidatesByTopic (soft priority)', () => {
    it('moves matching videos to the front while keeping non-matching videos in FIFO fallback order', () => {
      const queue = [
        { id: '1', title: 'How Roman Gladiators Actually Trained' },
        { id: '2', title: 'The Last Helicopter Out of Saigon' },
        { id: '3', title: 'Inside the Titanic Engine Room' },
        { id: '4', title: 'Why the Vietnam War Tunnel Rats Risked Everything at Cu Chi' },
      ];

      const { items, matchedCount } = ztteam_prioritizeCandidatesByTopic(queue, VIETNAM_WAR_TOPIC, (x) => ({
        title: x.title,
      }));

      expect(matchedCount).toBe(2);
      expect(items.map((x) => x.id)).toEqual(['4', '2', '1', '3']);
    });

    it('falls back to original FIFO order when no video matches the viral topic', () => {
      const queue = [
        { id: 'a', title: 'Ancient Egypt Pyramid Secrets' },
        { id: 'b', title: 'Titanic Passenger Letters' },
      ];
      const { items, matchedCount } = ztteam_prioritizeCandidatesByTopic(queue, VIETNAM_WAR_TOPIC, (x) => ({
        title: x.title,
      }));
      expect(matchedCount).toBe(0);
      expect(items.map((x) => x.id)).toEqual(['a', 'b']);
    });
  });

  describe('ztteam_pickBestPageWithTopicPriority', () => {
    it('routes a Vietnam War article to the page trending on Vietnam War even if another page has fewer queued posts', () => {
      const res = ztteam_pickBestPageWithTopicPriority(
        [
          { pageId: 'page-empty', queued: 0, lastAssignedAt: 0, viralTopic: null },
          { pageId: 'page-vietnam', queued: 5, lastAssignedAt: 999, viralTopic: VIETNAM_WAR_TOPIC },
        ],
        { title: 'The Untold Story of Khe Sanh During the Vietnam War' },
      );

      expect(res.pageId).toBe('page-vietnam');
      expect(res.matchedTopic).toBe(true);
    });

    it('balances load among multiple pages that share the same viral topic', () => {
      const res = ztteam_pickBestPageWithTopicPriority(
        [
          { pageId: 'vn-busy', queued: 8, lastAssignedAt: 100, viralTopic: VIETNAM_WAR_TOPIC },
          { pageId: 'vn-light', queued: 2, lastAssignedAt: 500, viralTopic: VIETNAM_WAR_TOPIC },
        ],
        { title: 'Secret Ho Chi Minh Trail Reconnaissance' },
      );

      expect(res.pageId).toBe('vn-light');
      expect(res.matchedTopic).toBe(true);
    });

    it('falls back to least-loaded page when article does not match any page viral topic', () => {
      const res = ztteam_pickBestPageWithTopicPriority(
        [
          { pageId: 'page-vietnam', queued: 5, lastAssignedAt: 100, viralTopic: VIETNAM_WAR_TOPIC },
          { pageId: 'page-empty', queued: 1, lastAssignedAt: 500, viralTopic: null },
        ],
        { title: 'The Lost Gold of Ancient Rome' },
      );

      expect(res.pageId).toBe('page-empty');
      expect(res.matchedTopic).toBe(false);
    });
  });

  describe('AI JSON parsers', () => {
    it('parses extracted viral topic and filters generic keywords', () => {
      const parsed = ztteam_parseExtractTopicResult(
        '```json\n{"topic":"Vietnam War","topic_vi":"Chiến tranh Việt Nam","keywords":["Vietnam War","war","Saigon","Tet Offensive","soldier"]}\n```',
      );
      expect(parsed.topic).toBe('Vietnam War');
      expect(parsed.topicVi).toBe('Chiến tranh Việt Nam');
      expect(parsed.keywords).toEqual(['vietnam war', 'saigon', 'tet offensive']);
    });

    it('parses batch topic match results', () => {
      const items = ztteam_parseBatchTopicMatchResult(
        '{"results":[{"id":"img-1","matched":true,"topic":"Vietnam War","keywords":["saigon","tet offensive"]},{"id":"img-2","matched":false,"topic":"World War II","keywords":["normandy"]}]}',
      );
      expect(items).toHaveLength(2);
      expect(items[0]).toEqual({
        id: 'img-1',
        matched: true,
        topic: 'Vietnam War',
        keywords: ['vietnam war', 'saigon', 'tet offensive'],
      });
      expect(items[1].matched).toBe(false);
    });
  });
});
