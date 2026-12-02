const cron = require('node-cron')

const schedule = (cronTime, job) => {
  cron.schedule(cronTime, job, {
    timezone: 'Europe/Helsinki',
  })
}

module.exports = {
  schedule,
}
