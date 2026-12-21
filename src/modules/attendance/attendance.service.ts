import { HttpService } from '@nestjs/axios';
import {
  BadRequestException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import APIResponse from 'src/common/utils/response';
import { MarkMeetingAttendanceDto } from './dto/markAttendance.dto';
import {
  API_ID,
  ERROR_MESSAGES,
  SUCCESS_MESSAGES,
} from 'src/common/utils/constants.util';
import { OnlineMeetingAdapter } from 'src/online-meeting-adapters/onlineMeeting.adapter';
import { AttendanceRecord, UserDetails } from 'src/common/utils/types';
import { EventRepetition } from '../event/entities/eventRepetition.entity';
import { Not, Repository } from 'typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { LoggerWinston } from 'src/common/logger/logger.util';

@Injectable()
export class AttendanceService implements OnModuleInit {
  // utilize apis of the attendance service to mark event attendance

  private readonly userServiceUrl: string;
  private readonly attendanceServiceUrl: string;
  private readonly onlineMeetingProvider: string;

  constructor(
    @InjectRepository(EventRepetition)
    private readonly eventRepetitionRepository: Repository<EventRepetition>,
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    private readonly onlineMeetingAdapter: OnlineMeetingAdapter,
  ) {
    this.userServiceUrl = this.configService.get('USER_SERVICE');
    this.attendanceServiceUrl = this.configService.get('ATTENDANCE_SERVICE');
    this.onlineMeetingProvider = this.configService.get(
      'ONLINE_MEETING_ADAPTER',
    );
  }

  // These settings are only needed for online-meeting attendance marking, so a missing one
  // must not stop the service from starting (sessions work without them).
  private missingSettings(): string[] {
    return [
      ['USER_SERVICE', this.userServiceUrl],
      ['ATTENDANCE_SERVICE', this.attendanceServiceUrl],
      ['ONLINE_MEETING_ADAPTER', this.onlineMeetingProvider],
    ]
      .filter(([, value]) => !value?.trim())
      .map(([name]) => name);
  }

  onModuleInit() {
    const missing = this.missingSettings();
    if (missing.length) {
      console.warn(
        `Online-meeting attendance marking is disabled. Missing settings: ${missing.join(', ')}`,
      );
    }
  }

  async markAttendanceForMeetingParticipants(
    markMeetingAttendanceDto: MarkMeetingAttendanceDto,
    userId: string,
    response: Response,
    authToken: string,
  ) {
    const apiId = API_ID.MARK_EVENT_ATTENDANCE;

    const missing = this.missingSettings();
    if (missing.length) {
      throw new InternalServerErrorException(
        `${ERROR_MESSAGES.ENVIRONMENT_VARIABLES_MISSING}: ${missing.join(', ')}`,
      );
    }

    // check event exists
    const eventRepetition = await this.eventRepetitionRepository.findOne({
      where: {
        eventRepetitionId: markMeetingAttendanceDto.eventRepetitionId,
        eventDetail: {
          status: Not('archived'),
          eventType: 'online',
        },
      },
      relations: ['eventDetail'], // Ensure eventDetail is included
      select: {
        eventRepetitionId: true,
        eventDetail: {
          onlineProvider: true,
          metadata: true as unknown as object,
        },
      },
    });

    if (
      !eventRepetition ||
      eventRepetition.eventDetail.onlineProvider.toLowerCase() !==
        this.onlineMeetingProvider.toLowerCase()
    ) {
      throw new BadRequestException(ERROR_MESSAGES.EVENT_DOES_NOT_EXIST);
    }

    // get meeting participants
    // A meeting nobody joined is a valid outcome: every cohort member is then marked absent below.
    // Other failures (meeting not found, Zoom errors) still fail the request.
    let participantIdentifiers: {
      identifiers: string[];
      inMeetingUserDetails: any[];
    };
    let noParticipants = false;
    try {
      participantIdentifiers = await this.onlineMeetingAdapter
        .getAdapter()
        .getMeetingParticipantsIdentifiers(
          markMeetingAttendanceDto.meetingId,
          markMeetingAttendanceDto.markAttendanceBy,
        );
    } catch (e) {
      if (
        e instanceof BadRequestException &&
        e.message === ERROR_MESSAGES.NO_PARTICIPANTS_FOUND
      ) {
        noParticipants = true;
        participantIdentifiers = { identifiers: [], inMeetingUserDetails: [] };
      } else {
        throw e;
      }
    }

    LoggerWinston.log(
      `markAttendance ${markMeetingAttendanceDto.eventRepetitionId}: ${participantIdentifiers.identifiers?.length} zoom participant identifier(s)`,
      apiId,
      userId,
    );

    let userDetailList: AttendanceRecord[] = [];
    if (!noParticipants) {
      // get userIds from email or username list in user service
      const userList: UserDetails[] = await this.getUserIdList(
        participantIdentifiers.identifiers,
        markMeetingAttendanceDto.markAttendanceBy,
        authToken,
        markMeetingAttendanceDto.tenantId,
      );

      // combine data from user service and meeting attendance
      userDetailList = this.onlineMeetingAdapter
        .getAdapter()
        .getParticipantAttendance(
          userList,
          participantIdentifiers.inMeetingUserDetails,
          markMeetingAttendanceDto.markAttendanceBy,
        );

      // No match is not an error: those cohort members are marked absent below so the
      // display-name mismatch becomes visible and can be raised, instead of failing silently.
      LoggerWinston.log(
        `markAttendance ${markMeetingAttendanceDto.eventRepetitionId}: ${userDetailList.length} zoom participant(s) matched a user`,
        apiId,
        userId,
      );
    }

    // Restrict attendance to this event's cohort(s) - the same Zoom link can be shared across
    // events/cohorts (e.g. via WhatsApp), so userDetailList may contain valid users who are
    // not actually enrolled in any of this event's cohorts.
    const metadata = eventRepetition.eventDetail.metadata as
      | { cohortId?: string | string[]; cohortIds?: string[] }
      | undefined;
    // cohortIds (plural) is the canonical field since multi-cohort support was added - an
    // event can be mapped to more than one cohort and every one of them must be processed,
    // not just the first. cohortId (singular) is a legacy fallback for older events.
    const cohortIds =
      Array.isArray(metadata?.cohortIds) && metadata.cohortIds.length
        ? metadata.cohortIds.filter(Boolean)
        : Array.isArray(metadata?.cohortId)
          ? metadata.cohortId.filter(Boolean)
          : [metadata?.cohortId].filter(Boolean);

    // Nobody attended (or nobody matched a user) and no cohort to mark absent: nothing to write.
    if (!userDetailList.length && !cohortIds.length) {
      throw new BadRequestException(
        noParticipants
          ? ERROR_MESSAGES.NO_PARTICIPANTS_FOUND
          : ERROR_MESSAGES.NO_USERS_FOUND,
      );
    }

    let scopedAttendanceList = userDetailList;
    if (cohortIds.length) {
      // Academic year looked up once (not per cohort); sequential cohort lookups were 5x slower than parallel.
      const academicYearId = await this.getActiveAcademicYearId(
        markMeetingAttendanceDto.tenantId,
        authToken,
      );
      // At most 3 lookups at once: 13+ parallel calls exhausted user-service's DB pool (500s),
      // while fully sequential was ~5x slower.
      const scopedPerCohort = [];
      for (let i = 0; i < cohortIds.length; i += 3) {
        scopedPerCohort.push(
          ...(await Promise.all(
            cohortIds.slice(i, i + 3).map(async (cohortId) => {
              const cohortMemberIds = await this.getCohortMemberIds(
                cohortId,
                markMeetingAttendanceDto.tenantId,
                authToken,
                academicYearId,
              );
              return this.buildCohortScopedAttendance(
                cohortMemberIds,
                userDetailList,
              );
            }),
          )),
        );
      }
      scopedAttendanceList = scopedPerCohort.flat();
    }

    LoggerWinston.log(
      `markAttendance ${markMeetingAttendanceDto.eventRepetitionId}: ${cohortIds.length} cohort(s), ${scopedAttendanceList.length} record(s) (${new Set(scopedAttendanceList.map((r) => r.userId)).size} unique users) going to bulkAttendance`,
      apiId,
      userId,
    );

    // mark attendance for each user
    const res = await this.markUsersAttendance(
      scopedAttendanceList,
      markMeetingAttendanceDto,
      userId,
      authToken,
    );

    LoggerWinston.log(
      SUCCESS_MESSAGES.ATTENDANCE_MARKED_FOR_MEETING,
      apiId,
      userId,
    );

    return response
      .status(HttpStatus.CREATED)
      .json(
        APIResponse.success(
          apiId,
          res,
          SUCCESS_MESSAGES.ATTENDANCE_MARKED_FOR_MEETING,
        ),
      );
  }

  async getUserIdList(
    identifiers: string[],
    markAttendanceBy: string,
    authToken: string,
    tenantId: string,
  ): Promise<UserDetails[]> {
    // get userIds for emails or usernames provided from user service
    try {
      const filters = {};

      if (markAttendanceBy === 'email') {
        filters['email'] = identifiers;
      } else if (markAttendanceBy === 'username') {
        filters['username'] = identifiers;
      }
      const userListResponse = await this.httpService.axiosRef.post(
        `${this.userServiceUrl}/user/v1/list`,
        {
          limit: identifiers.length,
          offset: 0,
          filters,
        },
        {
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: authToken,
            tenantId: tenantId,
          },
        },
      );

      // An empty list is valid here (no Zoom name matched a username); the caller handles it.
      return userListResponse.data.result.getUserDetails ?? [];
    } catch (e) {
      // user-service answers 404 "User does not exist" when no username matches; that is
      // "nobody matched", not a failure - those cohort members get marked absent.
      if (
        e?.response?.status === 404 &&
        e?.response?.data?.params?.errmsg === 'User does not exist'
      ) {
        return [];
      }
      LoggerWinston.error(
        'getUserIdList failed',
        `${e?.message} | status=${e?.response?.status ?? e?.status} | body=${JSON.stringify(e?.response?.data)}`,
        API_ID.MARK_EVENT_ATTENDANCE,
      );
      if (e.status === 404) {
        throw new BadRequestException(ERROR_MESSAGES.SERVICE_NOT_FOUND);
      }
      throw new InternalServerErrorException(ERROR_MESSAGES.USER_SERVICE_ERROR);
    }
  }

  async markUsersAttendance(
    userAttendance: AttendanceRecord[],
    markMeetingAttendanceDto: MarkMeetingAttendanceDto,
    loggedInUserId: string,
    authToken: string,
  ): Promise<any> {
    // mark attendance for each user in attendance service
    try {
      // attendance-service rejects large bodies (413 at ~700 records, 100kb body limit), so send in chunks.
      const CHUNK_SIZE = 250;
      const chunks: any[] = [];
      for (let i = 0; i < userAttendance.length; i += CHUNK_SIZE) {
        const attendanceMarkResponse = await this.httpService.axiosRef.post(
          `${this.attendanceServiceUrl}/api/v1/attendance/bulkAttendance?userId=${loggedInUserId}`,
          {
            attendanceDate: markMeetingAttendanceDto.attendanceDate,
            contextId: markMeetingAttendanceDto.eventRepetitionId,
            scope: markMeetingAttendanceDto.scope,
            context: 'event',
            userAttendance: userAttendance.slice(i, i + CHUNK_SIZE),
          },
          {
            headers: {
              Accept: 'application/json',
              tenantid: markMeetingAttendanceDto.tenantId,
              userId: loggedInUserId,
              Authorization: authToken,
            },
          },
        );
        chunks.push(attendanceMarkResponse.data);
      }

      return mergeBulkAttendanceChunks(chunks);
    } catch (e) {
      LoggerWinston.error(
        `bulkAttendance failed for ${markMeetingAttendanceDto.eventRepetitionId} (${userAttendance.length} record(s))`,
        `${e?.message} | code=${e?.code} | status=${e?.response?.status ?? e?.status} | body=${JSON.stringify(e?.response?.data)}`,
        API_ID.MARK_EVENT_ATTENDANCE,
      );
      if (e.status === 404) {
        throw new BadRequestException(
          `Service not found ${e?.response?.data?.message}`,
        );
      } else if (e.status === 400) {
        throw new BadRequestException(
          `Bad request ${e?.response?.data?.message}`,
        );
      }
      throw new InternalServerErrorException(
        ERROR_MESSAGES.ATTENDANCE_SERVICE_ERROR,
      );
    }
  }

  // Restricts meeting attendance to the event's cohort members - meeting participants who
  // are valid users but not part of this cohort (e.g. joined a Zoom link shared outside their
  // batch) are dropped, and cohort members who did not join the meeting are marked absent.
  buildCohortScopedAttendance(
    cohortMemberIds: string[],
    meetingAttendance: AttendanceRecord[],
  ): AttendanceRecord[] {
    const meetingByUser = new Map(
      meetingAttendance.map((record) => [record.userId, record]),
    );

    return cohortMemberIds.map((userId) => {
      const record = meetingByUser.get(userId);
      if (record && record.attendance === 'present') {
        return record;
      }
      return {
        userId,
        attendance: 'absent',
        metaData: {
          autoMarked: true,
          duration: 0,
          joinTime: null,
          leaveTime: null,
        },
      };
    });
  }

  async getActiveAcademicYearId(
    tenantId: string,
    authToken: string,
  ): Promise<string | undefined> {
    const response = await this.httpService.axiosRef.post(
      `${this.userServiceUrl}/user/v1/academicyears/list`,
      { isActive: true },
      {
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          tenantid: tenantId,
          Authorization: authToken,
        },
      },
    );
    return response.data?.result?.[0]?.id;
  }

  async getCohortMemberIds(
    cohortId: string,
    tenantId: string,
    authToken: string,
    academicYearId?: string,
  ): Promise<string[]> {
    try {
      academicYearId ??= await this.getActiveAcademicYearId(
        tenantId,
        authToken,
      );

      const t0 = Date.now();
      const PAGE = 1000;
      const userDetails = [];
      // page through the roster so a cohort of 1000+ is never silently cut off
      for (let offset = 0; ; offset += PAGE) {
        let page: any[];
        // user-service answers 500 "timeout exceeded when trying to connect" when its DB pool is busy
        for (let attempt = 1; ; attempt++) {
          try {
            const response = await this.httpService.axiosRef.post(
              `${this.userServiceUrl}/user/v1/cohortmember/list`,
              {
                limit: PAGE,
                offset,
                // only userIds are used; skips user-service's per-member custom field queries
                fieldShowHide: 'false',
                filters: {
                  cohortId,
                  academicYearIds: academicYearId ? [academicYearId] : [],
                  status: ['active'],
                  role: 'Learner',
                },
              },
              {
                headers: {
                  Accept: 'application/json',
                  'Content-Type': 'application/json',
                  academicyearid: academicYearId,
                  tenantid: tenantId,
                  Authorization: authToken,
                },
              },
            );
            page = response.data?.result?.userDetails || [];
            break;
          } catch (err) {
            const status = err?.response?.status;
            // user-service answers 404 for a cohort with no active Learners (or not mapped to
            // this academic year): that is an empty roster, not a failure.
            if (status === 404) {
              page = [];
              break;
            }
            if (attempt >= 3 || (status && status < 500)) throw err;
            await new Promise((r) => setTimeout(r, 1000 * attempt));
          }
        }
        userDetails.push(...page);
        if (page.length < PAGE) break;
      }
      LoggerWinston.log(
        `cohortmember/list ${cohortId}: ${userDetails.length} member(s) in ${Date.now() - t0}ms`,
        API_ID.MARK_EVENT_ATTENDANCE,
      );
      return userDetails.map((member) => member.userId);
    } catch (e) {
      LoggerWinston.error(
        `getCohortMemberIds failed for cohort ${cohortId}`,
        `${e?.message} | url=${e?.config?.url} | status=${e?.response?.status} | body=${JSON.stringify(e?.response?.data)}`,
        API_ID.MARK_EVENT_ATTENDANCE,
      );
      throw e;
    }
  }
}

// attendance-service answers {totalCount, responses} when every record saved, and
// {count, errors, successresults} when some failed. Normalise both and combine the chunks.
export function mergeBulkAttendanceChunks(chunks: any[]) {
  const responses = [];
  const errors = [];
  for (const c of chunks) {
    responses.push(...(c?.responses ?? c?.successresults ?? []));
    errors.push(...(c?.errors ?? []));
  }
  return { totalCount: responses.length, responses, errors };
}
