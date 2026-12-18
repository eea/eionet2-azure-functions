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
    apiPost: jest.fn(),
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

  const processor = require('./tagConsistencyReportProcessor');
  const logging = require('../lib/logging');
  const { apiGet, apiPost, apiDelete } = require('../lib/provider');

  return { processor, logging, apiGet, apiPost, apiDelete };
}

const MAIN_TEAM = 'main-team',
  OTHER_TEAM = 'other-team',
  MAPPINGS = [
    { Membership: 'TG-Soil', O365GroupId: MAIN_TEAM, Tag: 'TG-Soil' },
    { Membership: 'TG-Air', O365GroupId: MAIN_TEAM, Tag: 'TG-Air' },
    { Membership: 'WG-Other', O365GroupId: OTHER_TEAM, Tag: 'WG-Other' },
    { Membership: 'No-Group', Tag: 'No-Group' },
  ],
  COUNTRIES = { LV: 'Latvia', DE: 'Germany' },
  TEAM_NAMES = { [MAIN_TEAM]: 'Main', [OTHER_TEAM]: 'Other' };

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

function buildApiGet({ spUsers, teamTags, tagMembers, overrides = {} }) {
  return jest.fn((url) => {
    if (overrides[url]) {
      return Promise.resolve(overrides[url]);
    }
    if (url.includes('lists/user-list-id/items')) {
      return Promise.resolve({ success: true, data: { value: spUsers } });
    }
    const groupMatch = url.match(/groups\/([^/?]+)\?\$select=displayName$/);
    if (groupMatch) {
      return Promise.resolve({
        success: true,
        data: { displayName: TEAM_NAMES[groupMatch[1]] },
      });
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

describe('tagConsistencyReportProcessor', () => {
  const config = { UserListId: 'user-list-id', MainEionetGroupId: MAIN_TEAM };

  function newContext() {
    return { log: jest.fn(), error: jest.fn() };
  }

  test('logs missing and extra tags for a user without changing any data', async () => {
    const { processor, logging, apiGet, apiPost, apiDelete } = setupProcessor();
    const context = newContext();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: ['TG-Soil', 'WG-Other'], Country: 'LV' })],
        teamTags: {
          [MAIN_TEAM]: [tag('TG-Soil'), tag('TG-Air'), tag('Latvia')],
          [OTHER_TEAM]: [tag('WG-Other'), tag('Latvia')],
        },
        tagMembers: {
          [`${MAIN_TEAM}/tag-TG-Soil`]: [member('ad-1')],
          [`${MAIN_TEAM}/tag-TG-Air`]: [member('ad-1')],
          [`${MAIN_TEAM}/tag-Latvia`]: [member('ad-1')],
        },
      }),
    );

    const result = await processor.processTagConsistencyReport(config, context);

    expect(context.log).toHaveBeenCalledWith(
      'Tag inconsistencies for user User 1 (user1@example.com, ad-1): missing [WG-Other (Other), Latvia (Other)], should not have [TG-Air (Main)]',
    );
    expect(result).toEqual({
      checked: 1,
      usersWithInconsistencies: 1,
      missing: 2,
      extra: 1,
      skippedTags: 0,
      notInEntraId: 0,
    });
    expect(apiPost).not.toHaveBeenCalled();
    expect(apiDelete).not.toHaveBeenCalled();
    expect(logging.info).not.toHaveBeenCalled();
    expect(logging.error).not.toHaveBeenCalled();
  });

  test('does not report a consistent user', async () => {
    const { processor, apiGet } = setupProcessor();
    const context = newContext();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: ['TG-Soil'], Country: 'LV' })],
        teamTags: {
          [MAIN_TEAM]: [tag('TG-Soil'), tag('Latvia')],
          [OTHER_TEAM]: [tag('Latvia')],
        },
        tagMembers: {
          [`${MAIN_TEAM}/tag-TG-Soil`]: [member('ad-1')],
          [`${MAIN_TEAM}/tag-Latvia`]: [member('ad-1')],
          [`${OTHER_TEAM}/tag-Latvia`]: [member('AD-1')],
        },
      }),
    );

    const result = await processor.processTagConsistencyReport(config, context);

    expect(result).toEqual({
      checked: 1,
      usersWithInconsistencies: 0,
      missing: 0,
      extra: 0,
      skippedTags: 0,
      notInEntraId: 0,
    });
    expect(context.log).not.toHaveBeenCalledWith(
      expect.stringContaining('Tag inconsistencies for user'),
    );
  });

  test('expects the NFP and country tags in the main team for NFPs', async () => {
    const { processor, apiGet } = setupProcessor();
    const context = newContext();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { NFP: 'LV', Country: 'LV' })],
        teamTags: { [MAIN_TEAM]: [tag('National-Focal-Points'), tag('Germany')] },
        tagMembers: { [`${MAIN_TEAM}/tag-Germany`]: [member('ad-1')] },
      }),
    );

    await processor.processTagConsistencyReport(config, context);

    expect(context.log).toHaveBeenCalledWith(
      'Tag inconsistencies for user User 1 (user1@example.com, ad-1): missing [National-Focal-Points (Main), Latvia (Main)], should not have [Germany (Main)]',
    );
  });

  test('reports the National-Focal-Points tag of a user who is no longer NFP', async () => {
    const { processor, apiGet } = setupProcessor();
    const context = newContext();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Country: 'LV' })],
        teamTags: { [MAIN_TEAM]: [tag('National-Focal-Points')] },
        tagMembers: { [`${MAIN_TEAM}/tag-National-Focal-Points`]: [member('ad-1')] },
      }),
    );

    await processor.processTagConsistencyReport(config, context);

    expect(context.log).toHaveBeenCalledWith(
      'Tag inconsistencies for user User 1 (user1@example.com, ad-1): missing [], should not have [National-Focal-Points (Main)]',
    );
  });

  test('ignores hand-made tags, people not in the user list and mappings without a team', async () => {
    const { processor, apiGet } = setupProcessor();
    const context = newContext();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: ['No-Group'], Country: 'LV' })],
        teamTags: { [MAIN_TEAM]: [tag('WG-Hand-made'), tag('TG-Air')] },
        tagMembers: {
          [`${MAIN_TEAM}/tag-WG-Hand-made`]: [member('ad-1')],
          [`${MAIN_TEAM}/tag-TG-Air`]: [member('ad-unknown')],
        },
      }),
    );

    const result = await processor.processTagConsistencyReport(config, context);

    expect(result).toEqual({
      checked: 1,
      usersWithInconsistencies: 0,
      missing: 0,
      extra: 0,
      skippedTags: 0,
      notInEntraId: 0,
    });
    expect(apiGet).not.toHaveBeenCalledWith(
      expect.stringContaining('tag-WG-Hand-made/members'),
      true,
    );
  });

  test('merges duplicate records of the same user', async () => {
    const { processor, apiGet } = setupProcessor();
    const context = newContext();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [
          spUser('1', { Membership: ['TG-Soil'], Country: 'LV' }),
          spUser('1', { Membership: ['TG-Air'], Country: 'LV' }),
        ],
        teamTags: { [MAIN_TEAM]: [tag('TG-Soil'), tag('TG-Air'), tag('Latvia')] },
        tagMembers: {
          [`${MAIN_TEAM}/tag-TG-Soil`]: [member('ad-1')],
          [`${MAIN_TEAM}/tag-TG-Air`]: [member('ad-1')],
          [`${MAIN_TEAM}/tag-Latvia`]: [member('ad-1')],
        },
      }),
    );

    const result = await processor.processTagConsistencyReport(config, context);

    expect(result).toEqual({
      checked: 1,
      usersWithInconsistencies: 0,
      missing: 0,
      extra: 0,
      skippedTags: 0,
      notInEntraId: 0,
    });
  });

  test('uses the team id when the team name cannot be read', async () => {
    const { processor, apiGet } = setupProcessor();
    const context = newContext();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: ['TG-Soil'], Country: 'LV' })],
        teamTags: { [MAIN_TEAM]: [tag('TG-Soil'), tag('Latvia')] },
        tagMembers: { [`${MAIN_TEAM}/tag-Latvia`]: [member('ad-1')] },
        overrides: {
          [`https://graph/beta/groups/${MAIN_TEAM}?$select=displayName`]: {
            success: false,
            error: new Error('forbidden'),
          },
        },
      }),
    );

    await processor.processTagConsistencyReport(config, context);

    expect(context.log).toHaveBeenCalledWith(
      `Tag inconsistencies for user User 1 (user1@example.com, ad-1): missing [TG-Soil (${MAIN_TEAM})], should not have []`,
    );
  });

  test('does not report the full tags as missing but still reports them when not needed', async () => {
    const { processor, apiGet } = setupProcessor();
    const context = newContext();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [
          spUser('1', { Membership: ['TG-Air'], Country: 'LV' }),
          spUser('2', { Membership: [], Country: 'LV' }),
        ],
        teamTags: { [MAIN_TEAM]: [tag('TG-Air'), tag('Latvia')] },
        tagMembers: {
          [`${MAIN_TEAM}/tag-TG-Air`]: [member('ad-2')],
          [`${MAIN_TEAM}/tag-Latvia`]: [member('ad-1')],
        },
      }),
    );

    const result = await processor.processTagConsistencyReport(config, context);

    expect(context.log).not.toHaveBeenCalledWith(expect.stringContaining('User 1 '));
    expect(context.log).toHaveBeenCalledWith(
      'Tag inconsistencies for user User 2 (user2@example.com, ad-2): missing [], should not have [TG-Air (Main)]',
    );
    expect(result).toEqual(
      expect.objectContaining({ usersWithInconsistencies: 1, missing: 0, extra: 1 }),
    );
  });

  test('skips a tag whose members cannot be read and leaves it out of the missing tags', async () => {
    const { processor, logging, apiGet } = setupProcessor();
    const context = newContext();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: ['TG-Soil', 'WG-Other'], Country: 'LV' })],
        teamTags: {
          [MAIN_TEAM]: [tag('TG-Soil'), tag('Latvia')],
          [OTHER_TEAM]: [tag('WG-Other'), tag('Latvia')],
        },
        tagMembers: {
          [`${MAIN_TEAM}/tag-Latvia`]: [member('ad-1')],
          [`${OTHER_TEAM}/tag-Latvia`]: [member('ad-1')],
        },
        overrides: {
          [`https://graph/beta/teams/${MAIN_TEAM}/tags/tag-TG-Soil/members`]: {
            success: false,
            error: new Error('Request failed with status code 404'),
          },
        },
      }),
    );

    const result = await processor.processTagConsistencyReport(config, context);

    expect(context.log).toHaveBeenCalledWith(
      'Could not read the members of tag TG-Soil (Main): Request failed with status code 404',
    );
    expect(context.log).toHaveBeenCalledWith(
      'Tag inconsistencies for user User 1 (user1@example.com, ad-1): missing [WG-Other (Other)], should not have []',
    );
    expect(result).toEqual({
      checked: 1,
      usersWithInconsistencies: 1,
      missing: 1,
      extra: 0,
      skippedTags: 1,
      notInEntraId: 0,
    });
    expect(context.error).not.toHaveBeenCalled();
    expect(logging.error).not.toHaveBeenCalled();
  });

  test('does not report users deleted from Entra ID', async () => {
    const { processor, apiGet } = setupProcessor();
    const context = newContext();
    const notFound = new Error('Request failed with status code 404');
    notFound.response = { status: 404 };
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [
          spUser('1', { Membership: ['TG-Soil'], Country: 'LV' }),
          spUser('2', { Membership: ['TG-Soil'], Country: 'LV' }),
        ],
        teamTags: { [MAIN_TEAM]: [tag('TG-Soil'), tag('Latvia')] },
        tagMembers: {
          [`${MAIN_TEAM}/tag-TG-Soil`]: [member('ad-1'), member('ad-2')],
        },
        overrides: {
          'https://graph/beta/users/ad-1?$select=id': { success: false, error: notFound },
          'https://graph/beta/users/ad-2?$select=id': {
            success: false,
            error: new Error('throttled'),
          },
        },
      }),
    );

    const result = await processor.processTagConsistencyReport(config, context);

    expect(context.log).toHaveBeenCalledWith(
      'User User 1 (user1@example.com, ad-1) is not in Entra ID, tag inconsistencies not reported',
    );
    expect(context.log).toHaveBeenCalledWith(
      'Tag inconsistencies for user User 2 (user2@example.com, ad-2): missing [Latvia (Main)], should not have []',
    );
    expect(result).toEqual({
      checked: 2,
      usersWithInconsistencies: 1,
      missing: 1,
      extra: 0,
      skippedTags: 0,
      notInEntraId: 1,
    });
  });

  test('stops and logs the error in the console when the tags of a team cannot be read', async () => {
    const { processor, logging, apiGet } = setupProcessor();
    const context = newContext();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', { Membership: ['TG-Soil'], Country: 'LV' })],
        teamTags: {},
        tagMembers: {},
        overrides: {
          [`https://graph/beta/teams/${MAIN_TEAM}/tags`]: {
            success: false,
            error: new Error('throttled'),
          },
        },
      }),
    );

    const result = await processor.processTagConsistencyReport(config, context);

    expect(result).toEqual(new Error('throttled'));
    expect(context.error).toHaveBeenCalledWith('Tag consistency report failed:', 'throttled');
    expect(context.log).not.toHaveBeenCalledWith(
      expect.stringContaining('Tag inconsistencies for user'),
    );
    expect(logging.error).not.toHaveBeenCalled();
  });
});
