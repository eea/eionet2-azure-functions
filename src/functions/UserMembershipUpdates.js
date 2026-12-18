const { app } = require('@azure/functions');
const { getConfiguration } = require('./lib/configuration'),
  { processUsers } = require('./processors/userMembershipProcessor'),
  { processTagCleanup } = require('./processors/tagCleanupProcessor');

app.timer('UserMembershipUpdates', {
  schedule: process.env.USERMEMBERSHIPUPDATES_SCHEDULE || '0 0 4 * * *', // daily, 04:00
  handler: async (myTimer, context) => {
    context.log('Running UserMembershipUpdates...');

    try {
      const config = await getConfiguration();
      if (config) {
        await processUsers(config);
        await processTagCleanup(config, context);
      }
    } catch (err) {
      context.error('Error in UserMembershipUpdates:', err.message);
    }
  },
});
