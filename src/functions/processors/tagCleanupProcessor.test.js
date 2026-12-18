function setupProcessor() {
  jest.resetModules();

  jest.doMock('../lib/logging', () => ({
    PRIORITY: { HIGH: 'High', NORMAL: 'Normal', LOW: 'Low' },
    error: jest.fn(),
    warning: jest.fn(),
    info: jest.fn(),
  }));

  jest.doMock('../lib/provider', () => ({
    apiGet: jest.fn(),
    apiDelete: jest.fn(),
  }));

  jest.doMock('../lib/graphClient', () => ({
    apiConfigWithSite: {
      uri: 'https://graph/sites/test/',
    },
    apiConfig: {
      uri: 'https://graph/beta/',
    },
  }));

  jest.doMock('../lib/helpers/mappingHelper', () => ({
    initialize: jest.fn(),
    getMappings: jest.fn(() => MAPPINGS),
  }));

  jest.doMock('../lib/helpers/countryMappingHelper', () => ({
    initialize: jest.fn(),
    getCountryName: jest.fn((code) => COUNTRIES[code]),
    getCountryNames: jest.fn(() => Object.values(COUNTRIES)),
  }));

  const processor = require('./tagCleanupProcessor');
  const logging = require('../lib/logging');
  const { apiGet, apiDelete } = require('../lib/provider');

  return { processor, logging, apiGet, apiDelete };
}

const MAIN_TEAM = 'main-team',
  OTHER_TEAM = 'other-team',
  MAPPINGS = [
    { Membership: 'TG-Soil', O365GroupId: MAIN_TEAM, Tag: 'TG-Soil' },
    { Membership: 'TG-Air', O365GroupId: MAIN_TEAM, Tag: 'TG-Air' },
    { Membership: 'WG-Other', O365GroupId: OTHER_TEAM, Tag: 'WG-Other' },
    { Membership: 'No-Tag', O365GroupId: 'no-tag-team' },
  ],
  COUNTRIES = { LV: 'Latvia', DE: 'Germany' };

function spUser(id, fields) {
  return {
    id,
    fields: {
      Title: `User ${id}`,
      Email: `user${id}@example.com`,
      ADUserId: `ad-${id}`,
      ...fields,
    },
  };
}

function tag(name) {
  return { id: `tag-${name}`, displayName: name };
}

function member(userId) {
  return { id: `member-${userId}`, userId };
}

//Routes the Graph calls: the signed-in users from the user list, the tags of each team and
//the members of each tag.
function buildApiGet({ spUsers, teamTags, tagMembers, overrides = {} }) {
  return jest.fn((url) => {
    if (overrides[url]) {
      return Promise.resolve(overrides[url]);
    }
    if (url.includes('lists/user-list-id/items')) {
      return Promise.resolve({ success: true, data: { value: spUsers } });
    }
    const membersMatch = url.match(/teams\/([^/]+)\/tags\/([^/]+)\/members$/);
    if (membersMatch) {
      return Promise.resolve({
        success: true,
        data: { value: tagMembers[`${membersMatch[1]}/${membersMatch[2]}`] || [] },
      });
    }
    const tagsMatch = url.match(/teams\/([^/]+)\/tags$/);
    if (tagsMatch) {
      return Promise.resolve({ success: true, data: { value: teamTags[tagsMatch[1]] || [] } });
    }
    return Promise.resolve({ success: false, error: new Error(`Unexpected url ${url}`) });
  });
}

describe('tagCleanupProcessor', () => {
  const dryRunConfig = { UserListId: 'user-list-id', MainEionetGroupId: MAIN_TEAM },
    applyConfig = { ...dryRunConfig, TagRemovalApply: 'True' },
    context = { log: jest.fn() };

  test('dry run logs the inconsistent mapping tag without removing it', async () => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: ['TG-Soil'], Country: 'LV' })],
        teamTags: { [MAIN_TEAM]: [tag('TG-Soil'), tag('TG-Air')] },
        tagMembers: {
          [`${MAIN_TEAM}/tag-TG-Soil`]: [member('ad-1')],
          [`${MAIN_TEAM}/tag-TG-Air`]: [member('ad-1')],
        },
      }),
    );

    const result = await processor.processTagCleanup(dryRunConfig, context);

    expect(apiDelete).not.toHaveBeenCalled();
    expect(logging.info).toHaveBeenCalledTimes(1);
    expect(logging.info).toHaveBeenCalledWith(
      dryRunConfig,
      'Tag TG-Air would be removed from user User 1 (user1@example.com) (dry run)',
      undefined,
      expect.objectContaining({ ADUserId: 'ad-1' }),
      'UserMembershipUpdates',
      'Remove tag',
      'user1@example.com',
    );
    expect(result).toEqual(
      expect.objectContaining({ checked: 1, candidates: 1, wouldRemove: 1, removed: 0 }),
    );
  });

  test('removes the inconsistent tag through the tag member id', async () => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: [], OtherMemberships: ['TG-Soil'], Country: 'LV' })],
        teamTags: { [MAIN_TEAM]: [tag('TG-Soil'), tag('TG-Air')] },
        tagMembers: {
          [`${MAIN_TEAM}/tag-TG-Soil`]: [member('ad-1')],
          [`${MAIN_TEAM}/tag-TG-Air`]: [member('ad-1')],
        },
      }),
    );
    apiDelete.mockResolvedValue({ success: true });

    const result = await processor.processTagCleanup(applyConfig, context);

    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(apiDelete).toHaveBeenCalledWith(
      'https://graph/beta/teams/main-team/tags/tag-TG-Air/members/member-ad-1',
    );
    expect(logging.info).toHaveBeenCalledWith(
      applyConfig,
      'Tag TG-Air removed from user User 1 (user1@example.com)',
      undefined,
      expect.objectContaining({ ADUserId: 'ad-1' }),
      'UserMembershipUpdates',
      'Remove tag',
      'user1@example.com',
    );
    expect(result).toEqual(expect.objectContaining({ candidates: 1, removed: 1 }));
  });

  test('keeps the own country tag and removes the tag of another country', async () => {
    const { processor, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: [], Country: 'LV' })],
        teamTags: { [MAIN_TEAM]: [tag('Latvia'), tag('Germany')] },
        tagMembers: {
          [`${MAIN_TEAM}/tag-Latvia`]: [member('ad-1')],
          [`${MAIN_TEAM}/tag-Germany`]: [member('ad-1')],
        },
      }),
    );
    apiDelete.mockResolvedValue({ success: true });

    await processor.processTagCleanup(applyConfig, context);

    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(apiDelete).toHaveBeenCalledWith(
      'https://graph/beta/teams/main-team/tags/tag-Germany/members/member-ad-1',
    );
  });

  test('removes the NFP tag only from users who are no longer NFPs', async () => {
    const { processor, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [
          spUser('1', { NFP: true, Country: 'LV' }),
          spUser('2', { NFP: false, Country: 'LV' }),
        ],
        teamTags: { [MAIN_TEAM]: [tag('National-Focal-Points')] },
        tagMembers: {
          [`${MAIN_TEAM}/tag-National-Focal-Points`]: [member('ad-1'), member('ad-2')],
        },
      }),
    );
    apiDelete.mockResolvedValue({ success: true });

    await processor.processTagCleanup(applyConfig, context);

    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(apiDelete).toHaveBeenCalledWith(
      'https://graph/beta/teams/main-team/tags/tag-National-Focal-Points/members/member-ad-2',
    );
  });

  test('checks mapping tags in their own team', async () => {
    const { processor, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: ['TG-Soil'], Country: 'LV' })],
        teamTags: { [OTHER_TEAM]: [tag('WG-Other')] },
        tagMembers: { [`${OTHER_TEAM}/tag-WG-Other`]: [member('ad-1')] },
      }),
    );
    apiDelete.mockResolvedValue({ success: true });

    await processor.processTagCleanup(applyConfig, context);

    expect(apiGet).not.toHaveBeenCalledWith(expect.stringContaining('no-tag-team'), true);
    expect(apiDelete).toHaveBeenCalledWith(
      'https://graph/beta/teams/other-team/tags/tag-WG-Other/members/member-ad-1',
    );
  });

  test('ignores tags created by hand and people not in the signed-in user list', async () => {
    const { processor, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: [], Country: 'LV' })],
        teamTags: { [MAIN_TEAM]: [tag('WG-Cooperating-countries-NFPs'), tag('TG-Air')] },
        tagMembers: {
          [`${MAIN_TEAM}/tag-WG-Cooperating-countries-NFPs`]: [member('ad-1')],
          [`${MAIN_TEAM}/tag-TG-Air`]: [member('someone-else')],
        },
      }),
    );

    const result = await processor.processTagCleanup(applyConfig, context);

    expect(apiGet).not.toHaveBeenCalledWith(
      'https://graph/beta/teams/main-team/tags/tag-WG-Cooperating-countries-NFPs/members',
      true,
    );
    expect(apiDelete).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ candidates: 0 }));
  });

  test('keeps the tag when another record of the same user still needs it', async () => {
    const { processor, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [
          spUser('1', { ADUserId: 'AD-1', Membership: [], Country: 'LV' }),
          spUser('2', { ADUserId: 'ad-1', Membership: ['TG-Air'], Country: 'LV' }),
        ],
        teamTags: { [MAIN_TEAM]: [tag('TG-Air')] },
        tagMembers: { [`${MAIN_TEAM}/tag-TG-Air`]: [member('ad-1')] },
      }),
    );

    await processor.processTagCleanup(applyConfig, context);

    expect(apiDelete).not.toHaveBeenCalled();
  });

  test('removes nothing above the safety limit and logs a High priority error', async () => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    const count = processor.MAX_TAG_REMOVALS_PER_RUN + 1,
      spUsers = Array.from({ length: count }, (_, i) =>
        spUser(`${i}`, { Membership: [], Country: 'LV' }),
      );
    apiGet.mockImplementation(
      buildApiGet({
        spUsers,
        teamTags: { [MAIN_TEAM]: [tag('TG-Air')] },
        tagMembers: { [`${MAIN_TEAM}/tag-TG-Air`]: spUsers.map((u) => member(u.fields.ADUserId)) },
      }),
    );

    const result = await processor.processTagCleanup(applyConfig, context);

    expect(apiDelete).not.toHaveBeenCalled();
    expect(result).toBeInstanceOf(Error);
    expect(result.candidates).toHaveLength(count);
    expect(logging.error).toHaveBeenCalledWith(
      applyConfig,
      result,
      'UserMembershipUpdates',
      undefined,
      undefined,
      'High',
    );
  });

  test('skips a tag whose members cannot be read and still cleans up the others', async () => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: [], Country: 'LV' })],
        teamTags: { [MAIN_TEAM]: [tag('TG-Air'), tag('TG-Soil')] },
        tagMembers: { [`${MAIN_TEAM}/tag-TG-Soil`]: [member('ad-1')] },
        overrides: {
          'https://graph/beta/teams/main-team/tags/tag-TG-Air/members': {
            success: false,
            error: new Error('Request failed with status code 404'),
          },
        },
      }),
    );
    apiDelete.mockResolvedValue({ success: true });

    const result = await processor.processTagCleanup(applyConfig, context);

    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(apiDelete).toHaveBeenCalledWith(
      'https://graph/beta/teams/main-team/tags/tag-TG-Soil/members/member-ad-1',
    );
    expect(logging.error).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({ candidates: 1, removed: 1, failed: 0, skippedTags: 1 }),
    );
    expect(logging.warning).toHaveBeenCalledWith(
      applyConfig,
      'tag cleanup incomplete: 1 tags could not be read, 0 tag removals failed',
      undefined,
      expect.objectContaining({
        skippedTagNames: ['TG-Air (main-team)'],
        firstError: 'Request failed with status code 404',
      }),
      'UserMembershipUpdates',
    );
  });

  test('stops without removing anything when the tags of a team cannot be listed', async () => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    const listingError = new Error('throttled');
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: [], Country: 'LV' })],
        teamTags: { [MAIN_TEAM]: [tag('TG-Air')] },
        tagMembers: { [`${MAIN_TEAM}/tag-TG-Air`]: [member('ad-1')] },
        overrides: {
          'https://graph/beta/teams/main-team/tags': {
            success: false,
            error: listingError,
          },
        },
      }),
    );

    const result = await processor.processTagCleanup(applyConfig, context);

    expect(apiDelete).not.toHaveBeenCalled();
    expect(result).toBe(listingError);
    expect(logging.error).toHaveBeenCalledWith(
      applyConfig,
      listingError,
      'UserMembershipUpdates',
      undefined,
      undefined,
      'High',
    );
  });

  test('reports failed removals as a warning', async () => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: [], Country: 'LV' })],
        teamTags: { [MAIN_TEAM]: [tag('TG-Air')] },
        tagMembers: { [`${MAIN_TEAM}/tag-TG-Air`]: [member('ad-1')] },
      }),
    );
    apiDelete.mockResolvedValue({ success: false, error: new Error('forbidden') });

    const result = await processor.processTagCleanup(applyConfig, context);

    expect(result).toEqual(expect.objectContaining({ candidates: 1, removed: 0, failed: 1 }));
    expect(logging.warning).toHaveBeenCalledWith(
      applyConfig,
      'tag cleanup incomplete: 0 tags could not be read, 1 tag removals failed',
      undefined,
      expect.objectContaining({ failed: 1, firstError: 'forbidden' }),
      'UserMembershipUpdates',
    );
  });
});
