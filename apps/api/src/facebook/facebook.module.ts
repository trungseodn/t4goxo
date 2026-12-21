import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ZTTeamFacebookService } from './facebook.service';
import { ZTTeamFacebookController } from './facebook.controller';
import { FBAccountHealthCron } from './fb-account-health.cron';
import { ZTTeamViralTopicService } from './viral-topic.service';
import { ZTTeamViralTopicCron } from './viral-topic.cron';
import { PrismaModule } from '../prisma/prisma.module';
import { ZTTeamUsersModule } from '../users/users.module';
import { TelegramModule } from '../telegram/telegram.module';
import { ZTTeamAIModule } from '../ai/ai.module';
import { ZTTeamStoryTestModule } from '../story-test/story-test.module';

@Module({
  imports: [
    HttpModule,
    PrismaModule,
    ZTTeamUsersModule,
    TelegramModule,
    ZTTeamAIModule,
    ZTTeamStoryTestModule,
  ],
  providers: [ZTTeamFacebookService, FBAccountHealthCron, ZTTeamViralTopicService, ZTTeamViralTopicCron],
  controllers: [ZTTeamFacebookController],
  exports: [ZTTeamFacebookService, ZTTeamViralTopicService],
})
export class ZTTeamFacebookModule {}
