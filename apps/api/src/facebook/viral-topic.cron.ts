import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ZTTeamViralTopicService } from './viral-topic.service';

/**
 * ZTTeam: Cron Worker định kỳ mỗi 30 phút tự động kiểm tra video có lượt xem cao nhất trên từng Fanpage
 * để nhận diện chủ đề đang cắn đề xuất (vd: Chiến tranh Việt Nam) và ưu tiên đăng video cùng chủ đề.
 */
@Injectable()
export class ZTTeamViralTopicCron {
  private readonly logger = new Logger(ZTTeamViralTopicCron.name);
  private isRunning = false;

  constructor(private readonly viralTopicService: ZTTeamViralTopicService) {}

  @Cron(CronExpression.EVERY_30_MINUTES)
  async ztteam_handleCron() {
    if (process.env.ENABLE_AUTO_CRON === 'false') {
      return;
    }
    if (this.isRunning) {
      this.logger.warn('[ViralTopicCron] Tiến trình quét chủ đề đề xuất đang chạy, bỏ qua nhịp này.');
      return;
    }

    this.isRunning = true;
    try {
      await this.viralTopicService.ztteam_scanAllActivePages();
    } catch (err: any) {
      this.logger.error(`[ViralTopicCron] Lỗi quét chủ đề đề xuất: ${err.message}`);
    } finally {
      this.isRunning = false;
    }
  }
}
