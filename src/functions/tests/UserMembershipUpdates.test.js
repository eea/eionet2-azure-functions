function setupFunction() {
  jest.resetModules();

  let registered;
  jest.doMock('@azure/functions', () => ({
    app: {
      timer: jest.fn((name, definition) => {
        registered = { name, definition };
      }),
    },
  }));

  jest.doMock('../lib/configuration', () => ({
    getConfiguration: jest.fn(),
  }));

  jest.doMock('../processors/userMembershipProcessor', () => ({
    processUsers: jest.fn(),
  }));

  jest.doMock('../processors/tagCleanupProcessor', () => ({
    processTagCleanup: jest.fn(),
  }));

  require('../UserMembershipUpdates');

  const { getConfiguration } = require('../lib/configuration');
  const { processUsers } = require('../processors/userMembershipProcessor');
  const { processTagCleanup } = require('../processors/tagCleanupProcessor');

  return {
    timerName: registered.name,
    schedule: registered.definition.schedule,
    handler: registered.definition.handler,
    getConfiguration,
    processUsers,
    processTagCleanup,
  };
}

describe('UserMembershipUpdates function', () => {
  test('runs both processors when configuration exists', async () => {
    const { timerName, handler, getConfiguration, processUsers, processTagCleanup } =
      setupFunction();
    const config = { UserListId: 'u' };
    const context = { log: jest.fn(), error: jest.fn() };

    getConfiguration.mockResolvedValue(config);
    processUsers.mockResolvedValue();

    await handler({}, context);

    expect(timerName).toBe('UserMembershipUpdates');
    expect(processUsers).toHaveBeenCalledWith(config);
    expect(processTagCleanup).toHaveBeenCalledWith(config, context);
  });

  test('runs daily by default', () => {
    const previousSchedule = process.env.USERMEMBERSHIPUPDATES_SCHEDULE;
    delete process.env.USERMEMBERSHIPUPDATES_SCHEDULE;

    const { schedule } = setupFunction();

    expect(schedule).toBe('0 0 4 * * *');

    if (previousSchedule !== undefined) {
      process.env.USERMEMBERSHIPUPDATES_SCHEDULE = previousSchedule;
    }
  });

  test('does nothing when configuration is missing', async () => {
    const { handler, getConfiguration, processUsers, processTagCleanup } = setupFunction();
    const context = { log: jest.fn(), error: jest.fn() };

    getConfiguration.mockResolvedValue(undefined);

    await handler({}, context);

    expect(processUsers).not.toHaveBeenCalled();
    expect(processTagCleanup).not.toHaveBeenCalled();
  });

  test('logs function error', async () => {
    const { handler, getConfiguration, processUsers } = setupFunction();
    const context = { log: jest.fn(), error: jest.fn() };

    getConfiguration.mockResolvedValue({ UserListId: 'u' });
    processUsers.mockRejectedValue(new Error('membership failed'));

    await handler({}, context);

    expect(context.error).toHaveBeenCalledWith(
      'Error in UserMembershipUpdates:',
      'membership failed',
    );
  });
});
