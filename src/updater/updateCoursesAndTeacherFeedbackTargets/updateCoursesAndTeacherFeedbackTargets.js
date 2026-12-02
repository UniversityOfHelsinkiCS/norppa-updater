const dateFns = require('date-fns')
const Sentry = require('@sentry/node')
const { stringSimilarity } = require('string-similarity-js')
const { parseFromTimeZone } = require('date-fns-timezone')
const { Op } = require('sequelize')
const _ = require('lodash')

const {
  CourseUnit,
  CourseUnitsOrganisation,
  CourseRealisation,
  FeedbackTarget,
  Group,
  FeedbackTargetLog,
  UserFeedbackTarget,
  Survey,
  CourseRealisationsOrganisation,
  InactiveCourseRealisation,
  CourseRealisationsTag,
} = require('../../models')

const logger = require('../../util/logger')
const mangleData = require('../mangleData')
const { sequelize } = require('../../db/dbConnection')
const { safeBulkCreate } = require('../util')
const {
  createCourseRealisations,
  createInactiveCourseRealisations,
  deleteInactiveCourseRealisations,
  upsertManuallyEnabledCourseRealisation,
} = require('./createCourseRealisations')
const { fetchData } = require('../importerClient')
const { formatWithHours, getFeedbackCount, getPrimaryCourseUnitIdForCourseRealisation } = require('./utils')
const { createStudyGroups } = require('./createStudyGroups')
const { updateTeacherFeedbackTargets } = require('./updateTeacherFeedbackTargets')
const { getNorppaLevelOrganisationIds } = require('../../util/jami')

// if adding new valid realisation types, add them to importer's palaute config too
const validRealisationTypes = [
  { typeUrn: 'urn:code:course-unit-realisation-type:teaching-participation-lab' },
  { typeUrn: 'urn:code:course-unit-realisation-type:teaching-participation-online' },
  { typeUrn: 'urn:code:course-unit-realisation-type:teaching-participation-field-course' },
  { typeUrn: 'urn:code:course-unit-realisation-type:teaching-participation-project' },
  { typeUrn: 'urn:code:course-unit-realisation-type:teaching-participation-lectures' },
  { typeUrn: 'urn:code:course-unit-realisation-type:teaching-participation-small-group' },
  { typeUrn: 'urn:code:course-unit-realisation-type:teaching-participation-seminar' },
  { typeUrn: 'urn:code:course-unit-realisation-type:teaching-participation-blended' },
  { typeUrn: 'urn:code:course-unit-realisation-type:teaching-participation-contact' },
  { typeUrn: 'urn:code:course-unit-realisation-type:teaching-participation-distance' },
  { typeUrn: 'urn:code:course-unit-realisation-type:independent-work-project', organisationIds: ['hy-org-1000003401'] }, // language center
]

const inactiveRealisationTypes = [
  {
    typeUrn: 'urn:code:course-unit-realisation-type:independent-work-project',
    excludeOrganisationIds: ['hy-org-1000003401'],
  },
  { typeUrn: 'urn:code:course-unit-realisation-type:independent-work-essay' },
  { typeUrn: 'urn:code:course-unit-realisation-type:training-training' },
  { typeUrn: 'urn:code:course-unit-realisation-type:thesis-masters' },
]

const commonFeedbackName = {
  fi: 'Yleinen palaute kurssista',
  en: 'General feedback about the course',
  sv: 'Allmän respons om kursen',
}

const createCourseUnits = async courseUnits => {
  const ids = new Set()
  const filteredCourseUnits = courseUnits
    .filter(cu => {
      if (ids.has(cu.id)) return false
      ids.add(cu.id)
      return true
    })
    .map(({ id, groupId, name, code, validityPeriod }) => ({
      id,
      groupId,
      name,
      courseCode: code,
      validityPeriod,
    }))

  await safeBulkCreate({
    entityName: 'CourseUnit',
    entities: filteredCourseUnits,
    bulkCreate: async (e, opt) => CourseUnit.bulkCreate(e, opt),
    fallbackCreate: async (e, opt) => CourseUnit.upsert(e, opt),
    options: {
      updateOnDuplicate: ['name', 'groupId', 'courseCode', 'validityPeriod'],
    },
  })

  const norppaLevelOrgIds = await getNorppaLevelOrganisationIds()

  const courseUnitsOrganisations = courseUnits.flatMap(({ id: courseUnitId, organisations }) =>
    _.orderBy(
      organisations.filter(({ share, organisationId }) => share !== 0 && organisationId),
      [organisation => (norppaLevelOrgIds.includes(organisation.organisationId) ? 1 : 0), 'share'],
      ['desc', 'desc']
    ).map(({ organisationId }, index) => ({
      type: index === 0 ? 'PRIMARY' : 'DIRECT',
      courseUnitId,
      organisationId,
    }))
  )

  // In this case, bulk create does not work with unique constraint (course_unit_id, organisation_id), so upsert in a loop.
  for (const cuOrg of courseUnitsOrganisations) {
    await CourseUnitsOrganisation.upsert(cuOrg, {
      returning: [],
      conflictFields: ['course_unit_id', 'organisation_id'],
      updateOnDuplicate: ['type'],
    })
  }
}

const getIncludeCurs = async () => {
  const includeCurs = await InactiveCourseRealisation.findAll({
    where: {
      manuallyEnabled: true,
    },
    attributes: ['id'],
  })

  return includeCurs.map(({ id }) => id)
}

// Find the correct course unit for the course realisation.
// If teacher has requested specific course unit, it is selected directly.
// For courses that have different name in different languages, the course unit with the highest similarity ranking is chosen.
const getCourseUnit = ({ activityPeriod, courseUnits, id, name }) => {
  // Check if primary CU is explicitly defined based on teachers' feedback
  const primaryCourseUnitId = getPrimaryCourseUnitIdForCourseRealisation(id)
  if (primaryCourseUnitId) {
    const primaryCourseUnit = courseUnits.find(cu => cu.id === primaryCourseUnitId)
    if (primaryCourseUnit) return primaryCourseUnit
  }

  const { startDate: realisationStartDate } = activityPeriod

  // Filter out courseUnits where validityPeriod starts after the realisation starts.
  let potentialCourseUnits = courseUnits.filter(
    cu => !dateFns.isBefore(new Date(realisationStartDate), new Date(cu.validityPeriod.startDate))
  )
  // Fallback to original options if no 'overlapping' course units.
  potentialCourseUnits = potentialCourseUnits.length === 0 ? courseUnits : potentialCourseUnits

  const latestCourseUnit = potentialCourseUnits.sort((a, b) => {
    const { startDate: aStartDate } = a.validityPeriod
    const { startDate: bStartDate } = b.validityPeriod

    if (!aStartDate || !bStartDate) return 0

    return dateFns.isAfter(new Date(aStartDate), new Date(bStartDate)) ? -1 : 1
  })[0]

  const scientificallyAccurateCUs = potentialCourseUnits.map(courseUnit => {
    const getSimilarityRanking = language => stringSimilarity(name[language] ?? '', courseUnit.name[language] ?? '')

    const fiSimilarity = getSimilarityRanking('fi')
    const enSimilarity = getSimilarityRanking('en')
    const svSimilarity = getSimilarityRanking('sv')

    const similarityRanking = Math.max(fiSimilarity, enSimilarity, svSimilarity)

    return { ...courseUnit, similarityRanking }
  })

  const sortedCourseUnits = _.orderBy(
    scientificallyAccurateCUs,
    [
      'similarityRanking',
      cu => {
        const { startDate } = cu.validityPeriod.startDate

        return Date.parse(startDate)
      },
    ],
    ['desc', 'desc']
  )

  const courseUnit =
    sortedCourseUnits.find(({ validityPeriod }) => {
      const { startDate } = validityPeriod

      if (!startDate) return false

      return dateFns.isAfter(new Date(realisationStartDate), new Date(startDate))
    }) ?? sortedCourseUnits[0]

  return latestCourseUnit.code === courseUnit.code ? latestCourseUnit : courseUnit
}

const getResponsibilityInfos = (_courseUnit, courseRealisation) => {
  const combinedResponsibilityInfos = courseRealisation.responsibilityInfos //.concat(courseUnit.responsibilityInfos)

  const uniqueResponsibilityInfos = _.uniqBy(
    combinedResponsibilityInfos,
    ({ personId, roleUrn }) => `${personId}${roleUrn}`
  )

  return uniqueResponsibilityInfos
}

const createFeedbackTargets = async courses => {
  const courseIdToPersonIds = {}

  const feedbackTargetPayloads = courses.map(course => {
    const courseUnit = getCourseUnit(course)

    const responsibilityInfos = getResponsibilityInfos(courseUnit, course)

    courseIdToPersonIds[course.id] = responsibilityInfos
      .filter(({ personId }) => personId)
      .map(({ personId, roleUrn }) => ({ personId, roleUrn }))

    const courseEndDate = dateFns.endOfDay(new Date(course.activityPeriod.endDate))

    const opensAtWithoutTimeZone = formatWithHours(dateFns.startOfDay(courseEndDate))

    const opensAt = parseFromTimeZone(opensAtWithoutTimeZone, {
      timeZone: 'Europe/Helsinki',
    })

    const closesAtWithoutTimeZone = formatWithHours(dateFns.endOfDay(dateFns.addDays(courseEndDate, 14)))

    const closesAt = parseFromTimeZone(closesAtWithoutTimeZone, {
      timeZone: 'Europe/Helsinki',
    })

    return {
      feedbackType: 'courseRealisation',
      typeId: course.id,
      courseUnitId: courseUnit.id,
      courseRealisationId: course.id,
      name: commonFeedbackName,
      hidden: false,
      opensAt,
      closesAt,
    }
  })

  const existingCourseUnits = await CourseUnit.findAll({
    where: {
      id: {
        [Op.in]: _.uniq(feedbackTargetPayloads.map(({ courseUnitId }) => courseUnitId)),
      },
    },
    attributes: ['id'],
  })

  const existingCourseUnitIds = existingCourseUnits.map(({ id }) => id)

  const feedbackTargets = feedbackTargetPayloads.filter(({ courseUnitId }) =>
    existingCourseUnitIds.includes(courseUnitId)
  )

  const feedbackTargetsWithEditedDatesIds = await FeedbackTarget.findAll({
    where: {
      feedbackDatesEditedByTeacher: true,
    },
    attributes: ['typeId'],
  })

  const feedbackTargetsWithEditedDatesTypeIds = feedbackTargetsWithEditedDatesIds.map(fbt => fbt.typeId)

  const [feedbackTargetsWithEditedDates, feedbackTargetsWithoutEditedDates] = _.partition(feedbackTargets, fbt =>
    feedbackTargetsWithEditedDatesTypeIds.includes(fbt.typeId)
  )

  const feedbackTargetsWithEditedWithIds = await safeBulkCreate({
    entityName: 'FeedbackTarget',
    entities: feedbackTargetsWithEditedDates,
    bulkCreate: async (e, opts) => FeedbackTarget.bulkCreate(e, opts),
    fallbackCreate: async (e, opts) => FeedbackTarget.upsert(e, opts),
    options: {
      updateOnDuplicate: ['name', 'feedbackType', 'typeId', 'courseUnitId'],
      returning: ['id'],
    },
  })

  const feedbackTargetsWithoutEditedWithIds = await safeBulkCreate({
    entityName: 'FeedbackTarget',
    entities: feedbackTargetsWithoutEditedDates,
    bulkCreate: async (e, opts) => FeedbackTarget.bulkCreate(e, opts),
    fallbackCreate: async (e, opts) => FeedbackTarget.create(e, opts),
    options: {
      updateOnDuplicate: ['name', 'feedbackType', 'typeId', 'courseUnitId', 'opensAt', 'closesAt'],
      returning: ['id'],
    },
  })

  const feedbackTargetsWithIds = feedbackTargetsWithEditedWithIds.concat(feedbackTargetsWithoutEditedWithIds)

  const teacherGroups = await createStudyGroups(feedbackTargetsWithIds, courses)

  await updateTeacherFeedbackTargets(feedbackTargetsWithIds, teacherGroups, courseIdToPersonIds, courses)
}

const deleteCancelledCourses = async cancelledCourseIds => {
  const rows = await sequelize.query(
    `
    SELECT count(user_feedback_targets.feedback_id) as feedback_count, feedback_targets.course_realisation_id
    FROM user_feedback_targets
    INNER JOIN feedback_targets ON user_feedback_targets.feedback_target_id = feedback_targets.id
    WHERE feedback_targets.course_realisation_id IN (:cancelledCourseIds)
    GROUP BY feedback_targets.course_realisation_id
    HAVING count(user_feedback_targets.feedback_id) = 0
  `,
    {
      replacements: {
        cancelledCourseIds,
      },
      type: sequelize.QueryTypes.SELECT,
    }
  )

  const courseRealisationIds = rows.map(row => row.course_realisation_id)

  if (courseRealisationIds.length === 0) {
    return
  }

  const feedbackTargets = await FeedbackTarget.unscoped().findAll({
    where: {
      courseRealisationId: {
        [Op.in]: courseRealisationIds,
      },
    },
    attributes: ['id'],
  })

  const feedbackTargetIds = feedbackTargets.map(target => target.id)

  logger.info(`Starting to delete fbts with the following cur ids: ${courseRealisationIds}`)

  const destroyedUserFeedbackTargets = await UserFeedbackTarget.destroy({
    where: {
      feedbackTargetId: {
        [Op.in]: feedbackTargetIds,
      },
    },
  })

  logger.info(`Destroyed ${destroyedUserFeedbackTargets} user feedback targets`)

  const destroyedSurveys = await Survey.destroy({
    where: {
      feedbackTargetId: {
        [Op.in]: feedbackTargetIds,
      },
    },
  })

  logger.info(`Destroyed ${destroyedSurveys} surveys`)

  const destroyedFeedbackTargetLogs = await FeedbackTargetLog.destroy({
    where: {
      feedbackTargetId: {
        [Op.in]: feedbackTargetIds,
      },
    },
  })

  logger.info(`Destroyed ${destroyedFeedbackTargetLogs} logs`)

  const destroyedGroups = await Group.destroy({
    where: {
      feedbackTargetId: {
        [Op.in]: feedbackTargetIds,
      },
    },
  })

  logger.info(`Destroyed ${destroyedGroups} groups`)

  const destroyedFeedbackTargets = await FeedbackTarget.unscoped().destroy({
    where: {
      id: {
        [Op.in]: feedbackTargetIds,
      },
    },
  })

  logger.info(`Destroyed ${destroyedFeedbackTargets} feedback targets`)

  const destroyedCourseRealisationOrganisations = await CourseRealisationsOrganisation.destroy({
    where: {
      courseRealisationId: {
        [Op.in]: courseRealisationIds,
      },
    },
  })

  logger.info(`Destroyed ${destroyedCourseRealisationOrganisations} course realisation organisations`)

  const destroyedCourseRealisationsTags = await CourseRealisationsTag.destroy({
    where: {
      courseRealisationId: {
        [Op.in]: courseRealisationIds,
      },
    },
  })

  logger.info(`Destroyed ${destroyedCourseRealisationsTags} course realisations tags`)

  const destroyedCourseRealisations = await CourseRealisation.destroy({
    where: {
      id: {
        [Op.in]: courseRealisationIds,
      },
    },
  })

  logger.info(`Destroyed ${destroyedCourseRealisations} course realisations`)
}

const getArchivedCoursesToDelete = async courses => {
  const allArchivedCourses = courses.filter(course => course.flowState === 'ARCHIVED')

  await Promise.all(
    allArchivedCourses.map(async course => {
      const feedbackCount = await getFeedbackCount(course.id)
      course.feedbackCount = feedbackCount
    })
  )

  const archivedCoursesWithoutFeedback = allArchivedCourses.filter(course => course.feedbackCount === 0)

  return archivedCoursesWithoutFeedback
}

const isValidRealisationType = course =>
  validRealisationTypes.some(realisationType => {
    // realisationType does not match?
    if (realisationType.typeUrn !== course.courseUnitRealisationTypeUrn) return false

    // If realisationType has organisationIds defined, check that they overlap with course's organisation ids
    // See validRealisationTypes above
    if (realisationType.organisationIds) {
      const courseOrgIds = course.organisations.map(org => org.organisationId)
      if (_.intersection(courseOrgIds, realisationType.organisationIds).length === 0) return false
    }

    return true
  })

const isInactiveRealisationType = course =>
  inactiveRealisationTypes.some(realisationType => {
    // realisationType does not match?
    if (realisationType.typeUrn !== course.courseUnitRealisationTypeUrn) return false

    // If realisationType has excludeOrganisationIds defined, check that they do not overlap with course's organisation ids
    // See inactiveRealisationTypes above
    if (realisationType.excludeOrganisationIds) {
      const courseOrgIds = course.organisations.map(org => org.organisationId)
      if (_.intersection(courseOrgIds, realisationType.excludeOrganisationIds).length > 0) return false
    }

    return true
  })

// Old AY course units are not imported. Already existing ones remain in db.
const isOldAyCourseUnit = ({ code }) => code.startsWith('AY') && !code.match('^AY[0-9]+$')

const coursesHandler = async initialCourses => {
  // Filter out DELETED and DRAFT courses
  const courses = initialCourses.filter(c => !['DELETED', 'DRAFT'].includes(c.documentState))

  const courseUnits = courses.flatMap(course => course.courseUnits).filter(cu => !isOldAyCourseUnit(cu))

  await createCourseUnits(courseUnits)

  const includeCurs = await getIncludeCurs()

  // Course unit check is needed, getCourseUnit crashes without course units
  const isUpdatable = course =>
    course.courseUnits.length && course.flowState !== 'CANCELLED' && course.flowState !== 'ARCHIVED'

  const norppaEnabledCourses = courses.filter(course => isUpdatable(course) && includeCurs.includes(course.id))

  const sisuFilteredCourses = courses.filter(course => isUpdatable(course) && isValidRealisationType(course))

  const filteredCourses = _.uniqBy(norppaEnabledCourses.concat(sisuFilteredCourses), 'id')

  const cancelledCourses = courses.filter(course => course.flowState === 'CANCELLED')

  const cancelledCourseIds = cancelledCourses.map(course => course.id)

  const archivedCourses = await getArchivedCoursesToDelete(courses)
  const archivedCourseIds = archivedCourses.map(course => course.id)

  const deletedOrDraftCourses = initialCourses.filter(c => ['DELETED', 'DRAFT'].includes(c.documentState))
  const deletedOrDraftCourseIds = deletedOrDraftCourses.map(course => course.id)

  await createCourseRealisations(filteredCourses)

  await createFeedbackTargets(filteredCourses)

  if (cancelledCourseIds.length > 0) await deleteCancelledCourses(cancelledCourseIds)
  if (archivedCourseIds.length > 0) await deleteCancelledCourses(archivedCourseIds)
  if (deletedOrDraftCourses.length > 0) await deleteCancelledCourses(deletedOrDraftCourseIds)

  const inactiveCourseRealisations = courses.filter(
    course => course.courseUnits.length && isInactiveRealisationType(course) && course.flowState !== 'CANCELLED'
  )

  await createInactiveCourseRealisations(inactiveCourseRealisations)
  // Delete inactive course realisations that are acually active
  if (sisuFilteredCourses.length > 0) {
    await deleteInactiveCourseRealisations(sisuFilteredCourses)
  }
}

// default 1000, set to 10 for example when debugging
const BATCH_SIZE = 1000

/**
 * Error with a message meant to be shown to the admin
 */
class ManualCourseError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'ManualCourseError'
    this.status = status
  }
}

// Importer endpoint returns only ACTIVE realisations, 404 for unknown, DELETED and DRAFT ones
const fetchCourseRealisation = async id => {
  try {
    return await fetchData(
      `course_unit_realisation_with_course_unit/${encodeURIComponent(id)}`,
      undefined,
      data => data?.id === id
    )
  } catch (error) {
    if (error.response?.status === 404) {
      throw new ManualCourseError(`Course realisation ${id} was not found in Sisu data (or it is deleted or a draft)`, 404)
    }
    throw error
  }
}

/**
 * Returns a reason why the course realisation cannot get a feedback target, or null if it can.
 * Checks everything that would otherwise lead to a crash or a course realisation without a feedback target.
 */
const getManualCourseValidationError = async course => {
  // Only realisation types that the updater doesn't handle otherwise can be added manually
  if (isValidRealisationType(course)) return 'already gets a feedback target automatically'
  if (isInactiveRealisationType(course)) {
    return 'has an inactive realisation type, enable it from the inactive course realisations list instead'
  }
  if (course.flowState === 'CANCELLED') return 'is cancelled'
  if (course.flowState === 'ARCHIVED') return 'is archived'
  if (!course.activityPeriod?.startDate || !course.activityPeriod?.endDate) {
    return 'does not have both start and end dates'
  }
  if (!course.courseUnits?.length) return 'is not linked to any course unit'

  const courseUnit = getCourseUnit(course)
  if (isOldAyCourseUnit(courseUnit)) {
    const existingCourseUnit = await CourseUnit.findByPk(courseUnit.id, { attributes: ['id'] })
    if (!existingCourseUnit) return `belongs to course unit ${courseUnit.code}, which is not imported to Norppa`
  }

  return null
}

/**
 * Adds a single course realisation whose realisation type is neither valid nor inactive
 * (e.g. an exam) and creates feedback target for it.
 * The realisation is marked manually enabled, so that the nightly updater keeps it up to date.
 * @returns {Promise<number>} id of the feedback target
 */
const addManuallyEnabledCourse = async id => {
  const course = await fetchCourseRealisation(id)

  const validationError = await getManualCourseValidationError(course)
  if (validationError) throw new ManualCourseError(`Course realisation ${id} ${validationError}`)

  // Exists if the realisation has been added before
  const existingRecord = await InactiveCourseRealisation.findByPk(id, { attributes: ['id', 'manuallyEnabled'] })

  let feedbackTarget
  try {
    await upsertManuallyEnabledCourseRealisation(course)
    await coursesHandler([course])

    feedbackTarget = await FeedbackTarget.unscoped().findOne({
      where: { courseRealisationId: id, feedbackType: 'courseRealisation' },
      attributes: ['id'],
    })
    if (!feedbackTarget) throw new Error(`Feedback target was not created for course realisation ${id}`)
  } catch (error) {
    // Restore the previous state, so that a failed course isn't left for the nightly updater to retry
    // or listed in the inactive course realisations list. Nothing else creates records for these types.
    if (!existingRecord) {
      await InactiveCourseRealisation.destroy({ where: { id } })
    } else if (!existingRecord.manuallyEnabled) {
      await InactiveCourseRealisation.update({ manuallyEnabled: false }, { where: { id } })
    }
    throw error
  }

  logger.info(`[UPDATER] Manually added course realisation ${id}, feedback target ${feedbackTarget.id}`)

  return feedbackTarget.id
}

// Manually enabled course realisations that ended longer ago than this are no longer updated one by one
const MANUALLY_ENABLED_UPDATE_MONTHS_AFTER_END = 12

/**
 * Updates manually enabled course realisations that the bulk update did not include (not Norppa type)
 * Realisations that ended more than MANUALLY_ENABLED_UPDATE_MONTHS_AFTER_END months ago are skipped.
 * Errors are logged so that they don't stop the rest of the updater.
 */
const updateManuallyEnabledCourses = async handledIds => {
  const records = await InactiveCourseRealisation.findAll({
    where: {
      manuallyEnabled: true,
      endDate: { [Op.gt]: dateFns.subMonths(new Date(), MANUALLY_ENABLED_UPDATE_MONTHS_AFTER_END) },
    },
    attributes: ['id'],
  })
  const ids = records.map(({ id }) => id).filter(id => !handledIds.has(id))
  logger.info(`[UPDATER] Updating ${ids.length} manually enabled course realisations`)

  const courses = []
  const missingIds = []
  for (const id of ids) {
    try {
      const course = await fetchCourseRealisation(id)
      // Keeps the stored name and dates in sync with Sisu
      await upsertManuallyEnabledCourseRealisation(course)
      courses.push(course)
    } catch (error) {
      if (error.status === 404) missingIds.push(id)
      else logger.error(`[UPDATER] Failed to fetch manually enabled course realisation ${id}: ${error.message}`)
    }
  }

  // Deleted or draft in Sisu. Bulk update would clean these up if it included them.
  if (missingIds.length > 0) {
    try {
      await deleteCancelledCourses(missingIds)
    } catch (error) {
      logger.error(`[UPDATER] Failed to delete missing manually enabled course realisations: ${error.message}`)
      Sentry.captureException(error)
    }
  }

  for (const batch of _.chunk(courses, BATCH_SIZE)) {
    try {
      await coursesHandler(batch)
    } catch (error) {
      logger.error(`[UPDATER] Failed to update manually enabled course realisations: ${error.message}`)
      Sentry.captureException(error)
    }
  }
}

const updateCoursesAndTeacherFeedbackTargets = async () => {
  const handledIds = new Set()
  await mangleData('course_unit_realisations_with_course_units', BATCH_SIZE, async courses => {
    await coursesHandler(courses)
    courses.forEach(({ id }) => handledIds.add(id))
  })
  await updateManuallyEnabledCourses(handledIds)
}

module.exports = {
  updateCoursesAndTeacherFeedbackTargets,
  deleteCancelledCourses,
  addManuallyEnabledCourse,
  ManualCourseError,
}
