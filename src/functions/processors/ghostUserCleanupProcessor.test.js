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

  const processor = require('./ghostUserCleanupProcessor');
  const logging = require('../lib/logging');
  const { apiGet, apiDelete } = require('../lib/provider');

  return { processor, logging, apiGet, apiDelete };
}

const ACTIVE_ID = '11111111-1111-1111-1111-111111111111',
  GHOST_ID = '22222222-2222-2222-2222-222222222222',
  SOFT_DELETED_ID = '33333333-3333-3333-3333-333333333333';

function spUser(id, adUserId, title = `User ${id}`) {
  return {
    id,
    fields: { Title: title, Email: `user${id}@example.com`, ADUserId: adUserId },
  };
}

function notFound() {
  return {
    success: false,
    error: { response: { status: 404, data: { error: { code: 'Request_ResourceNotFound' } } } },
  };
}

//Routes the Graph calls: the SharePoint user list, the Entra users listing, then the
//per-candidate confirmation (users/{id}) and recycle bin (directory/deletedItems/{id}).
function buildApiGet({
  spUsers,
  entraIds = [ACTIVE_ID],
  existing = [],
  softDeleted = [],
  overrides = {},
}) {
  return jest.fn((url) => {
    if (overrides[url]) {
      return Promise.resolve(overrides[url]);
    }
    if (url.includes('lists/user-list-id/items')) {
      return Promise.resolve({ success: true, data: { value: spUsers } });
    }
    if (url.startsWith('https://graph/beta/users?$select=id')) {
      return Promise.resolve({ success: true, data: { value: entraIds.map((id) => ({ id })) } });
    }
    const userMatch = url.match(/beta\/users\/([^?]+)/);
    if (userMatch) {
      return Promise.resolve(
        existing.includes(userMatch[1])
          ? { success: true, data: { id: userMatch[1] } }
          : notFound(),
      );
    }
    const deletedMatch = url.match(/deletedItems\/([^?]+)/);
    if (deletedMatch) {
      return Promise.resolve(
        softDeleted.includes(deletedMatch[1])
          ? { success: true, data: { id: deletedMatch[1] } }
          : notFound(),
      );
    }
    return Promise.resolve({ success: false, error: new Error(`Unexpected url ${url}`) });
  });
}

describe('ghostUserCleanupProcessor', () => {
  const dryRunConfig = { UserListId: 'user-list-id' },
    applyConfig = { UserListId: 'user-list-id', GhostUserRemovalApply: 'True' },
    context = { log: jest.fn() };

  test('dry run logs the ghost user without removing it', async () => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({ spUsers: [spUser('1', ACTIVE_ID), spUser('2', GHOST_ID, 'Ghost')] }),
    );

    const result = await processor.processGhostUserCleanup(dryRunConfig, context);

    expect(apiDelete).not.toHaveBeenCalled();
    expect(logging.info).toHaveBeenCalledWith(
      dryRunConfig,
      'User Ghost (user2@example.com) would be removed as no longer in Entra ID (dry run)',
      undefined,
      expect.objectContaining({ ADUserId: GHOST_ID }),
      'GhostUserCleanup',
      'Remove ghost user',
      'user2@example.com',
    );
    expect(result).toEqual(
      expect.objectContaining({ checked: 2, candidates: 1, wouldRemove: 1, removed: 0 }),
    );
  });

  test('removes a confirmed ghost user and logs it with the full record', async () => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({ spUsers: [spUser('1', ACTIVE_ID), spUser('2', GHOST_ID, 'Ghost')] }),
    );
    apiDelete.mockResolvedValue({ success: true });

    const result = await processor.processGhostUserCleanup(applyConfig, context);

    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(apiDelete).toHaveBeenCalledWith('https://graph/sites/test/lists/user-list-id/items/2');
    expect(logging.info).toHaveBeenCalledWith(
      applyConfig,
      'User Ghost (user2@example.com) removed as no longer in Entra ID',
      undefined,
      expect.objectContaining({ Title: 'Ghost', ADUserId: GHOST_ID }),
      'GhostUserCleanup',
      'Remove ghost user',
      'user2@example.com',
    );
    expect(logging.warning).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ candidates: 1, removed: 1 }));
  });

  test('matches Entra ids case-insensitively and skips records without a valid ADUserId', async () => {
    const { processor, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [
          spUser('1', ACTIVE_ID.toUpperCase()),
          spUser('2', undefined),
          spUser('3', ''),
          spUser('4', 'not-a-guid'),
        ],
      }),
    );

    const result = await processor.processGhostUserCleanup(applyConfig, context);

    expect(apiDelete).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ checked: 4, invalid: 3, candidates: 0 }));
  });

  test('removes nobody and raises a High error when candidates exceed the safety limit', async () => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    const spUsers = [];
    for (let i = 0; i <= processor.MAX_GHOST_USERS_PER_RUN; i++) {
      spUsers.push(spUser(`${i}`, `00000000-0000-0000-0000-${`${i}`.padStart(12, '0')}`));
    }
    apiGet.mockImplementation(buildApiGet({ spUsers }));

    const result = await processor.processGhostUserCleanup(applyConfig, context);

    expect(result).toBeInstanceOf(Error);
    expect(result.message).toContain('21 ghost user candidates found');
    expect(result.candidates).toHaveLength(21);
    expect(apiDelete).not.toHaveBeenCalled();
    expect(apiGet).not.toHaveBeenCalledWith(expect.stringMatching(/beta\/users\//), false, true);
    expect(logging.error).toHaveBeenCalledWith(
      applyConfig,
      result,
      'GhostUserCleanup',
      undefined,
      undefined,
      logging.PRIORITY.HIGH,
    );
  });

  test('aborts without removing anyone when an Entra users page fails', async () => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    const pageError = new Error('Too many requests');
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', GHOST_ID)],
        overrides: {
          'https://graph/beta/users?$select=id&$top=999': { success: false, error: pageError },
        },
      }),
    );

    const result = await processor.processGhostUserCleanup(applyConfig, context);

    expect(result).toBe(pageError);
    expect(apiDelete).not.toHaveBeenCalled();
    expect(logging.error).toHaveBeenCalledWith(
      applyConfig,
      pageError,
      'GhostUserCleanup',
      undefined,
      undefined,
      logging.PRIORITY.HIGH,
    );
  });

  test('keeps users that are still in the Entra ID recycle bin', async () => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({ spUsers: [spUser('1', SOFT_DELETED_ID)], softDeleted: [SOFT_DELETED_ID] }),
    );

    const result = await processor.processGhostUserCleanup(applyConfig, context);

    expect(apiDelete).not.toHaveBeenCalled();
    expect(logging.info).toHaveBeenCalledTimes(1);
    expect(result).toEqual(expect.objectContaining({ candidates: 1, pending: 1, removed: 0 }));
  });

  test('keeps users found on the second check', async () => {
    const { processor, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({ spUsers: [spUser('1', GHOST_ID)], existing: [GHOST_ID] }),
    );

    const result = await processor.processGhostUserCleanup(applyConfig, context);

    expect(apiDelete).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ stillInEntra: 1, removed: 0 }));
  });

  test.each([
    ['a throttled user lookup', `https://graph/beta/users/${GHOST_ID}?$select=id`, 429, undefined],
    [
      'a 404 with another error code',
      `https://graph/beta/users/${GHOST_ID}?$select=id`,
      404,
      'Authorization_RequestDenied',
    ],
    [
      'a failed recycle bin lookup',
      `https://graph/beta/directory/deletedItems/${GHOST_ID}?$select=id`,
      503,
      undefined,
    ],
  ])('does not remove a candidate after %s', async (_, url, status, code) => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({
        spUsers: [spUser('1', GHOST_ID)],
        overrides: {
          [url]: {
            success: false,
            error: { message: 'lookup failed', response: { status, data: { error: { code } } } },
          },
        },
      }),
    );

    const result = await processor.processGhostUserCleanup(applyConfig, context);

    expect(apiDelete).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ unconfirmed: 1, removed: 0 }));
    expect(logging.warning).toHaveBeenCalledWith(
      applyConfig,
      'cleanup incomplete: 1 candidates could not be confirmed in Entra ID, 0 removals failed',
      undefined,
      expect.objectContaining({ firstError: 'lookup failed' }),
      'GhostUserCleanup',
    );
  });

  test('confirms a duplicated ADUserId once and removes every record', async () => {
    const { processor, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(
      buildApiGet({ spUsers: [spUser('1', GHOST_ID), spUser('2', GHOST_ID)] }),
    );
    apiDelete.mockResolvedValue({ success: true });

    const result = await processor.processGhostUserCleanup(applyConfig, context);

    expect(apiGet).toHaveBeenCalledWith(
      `https://graph/beta/users/${GHOST_ID}?$select=id`,
      false,
      true,
    );
    expect(
      apiGet.mock.calls.filter(([url]) => url.startsWith(`https://graph/beta/users/${GHOST_ID}`)),
    ).toHaveLength(1);
    expect(apiDelete).toHaveBeenCalledTimes(2);
    expect(result).toEqual(expect.objectContaining({ removed: 2 }));
  });

  test('reports a failed removal as a warning', async () => {
    const { processor, logging, apiGet, apiDelete } = setupProcessor();
    apiGet.mockImplementation(buildApiGet({ spUsers: [spUser('1', GHOST_ID)] }));
    apiDelete.mockResolvedValue({ success: false, error: new Error('delete failed') });

    const result = await processor.processGhostUserCleanup(applyConfig, context);

    expect(result).toEqual(expect.objectContaining({ removed: 0, failed: 1 }));
    expect(logging.info).not.toHaveBeenCalled();
    expect(logging.warning).toHaveBeenCalledWith(
      applyConfig,
      'cleanup incomplete: 0 candidates could not be confirmed in Entra ID, 1 removals failed',
      undefined,
      expect.objectContaining({ firstError: 'delete failed' }),
      'GhostUserCleanup',
    );
  });
});
