const express = require('express')
const Sentry = require('@sentry/node')

const { connectToDatabase } = require('./db/dbConnection')
const { initializeFunctions } = require('./db/postgresFunctions')
const { updater } = require('./updater')
const {
  updateEnrolmentsOfCourse,
} = require('./updater/updateStudentFeedbackTargets')
const {
  deleteCancelledCourses,
  addManuallyEnabledCourse,
  ManualCourseError,
} = require('./updater/updateCoursesAndTeacherFeedbackTargets')
const { start: startEnrolmentsCron } = require('./util/updateEnrolmentsCron')
const logger = require('./util/logger')
const { PORT, NODE_ENV } = require('./util/config')
const initializeSentry = require('./util/sentry')
const { redis } = require('./util/redisClient')

const app = express()

initializeSentry(app)

app.use(Sentry.Handlers.requestHandler())
app.use(Sentry.Handlers.tracingHandler())

app.get('/ping', (_, res) => res.send('pong'))

app.get('/run', (_, res) => {
  updater.run()

  return res.status(202).end()
})

app.post('/enrolments/:id', async (req, res) => {
  const { id } = req.params

  const ok = await updateEnrolmentsOfCourse(id)

  return res.status(ok ? 201 : 500).end()
})

/**
 * Adds a single course realisation whose realisation type the updater doesn't handle otherwise (e.g. an exam)
 * and creates feedback targets for it.
 */
app.post('/courses/:id', async (req, res) => {
  const { id } = req.params

  let feedbackTargetId
  try {
    feedbackTargetId = await addManuallyEnabledCourse(id)
  } catch (error) {
    if (error instanceof ManualCourseError) {
      return res.status(error.status).send({ message: error.message })
    }
    logger.error(`[UPDATER] Failed to add course realisation ${id}: ${error.message}`)
    Sentry.captureException(error)
    return res.status(500).send({ message: `Failed to add course realisation ${id}` })
  }

  // Returns 0 also when the course has no enrolments yet. They are synced by the nightly updater.
  const enrolmentsUpdated = Boolean(await updateEnrolmentsOfCourse(id))

  return res.status(201).send({ feedbackTargetId, enrolmentsUpdated })
})

app.delete('/courses/:id', async (req, res) => {
  const { id } = req.params

  await deleteCancelledCourses([id])

  return res.status(202).end()
})

app.use(Sentry.Handlers.errorHandler())

const start = async () => {
  await connectToDatabase()
  await initializeFunctions()
  await redis.connect()
  await updater.checkStatusOnStartup()
  await updater.start()
  await startEnrolmentsCron()

  app.listen(PORT, () => {
    logger.info(`Started on port ${PORT} with environment ${NODE_ENV}`)
  })
}

start()
