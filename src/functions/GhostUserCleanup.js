const { app } = require('@azure/functions');
const { getConfiguration } = require('./lib/configuration'),
  { processGhostUserCleanup } = require('./processors/ghostUserCleanupProcessor');

app.timer('GhostUserCleanup', {
  schedule: process.env.GHOSTUSERCLEANUP_SCHEDULE || '0 0 2 * * 0', // weekly, Sunday 02:00
  handler: async (myTimer, context) => {
    context.log('Running GhostUserCleanup...');

    try {
      const config = await getConfiguration();
      if (config) {
        await processGhostUserCleanup(config, context);
      }
    } catch (err) {
      context.error('Error in GhostUserCleanup:', err.message);
    }
  },
});
