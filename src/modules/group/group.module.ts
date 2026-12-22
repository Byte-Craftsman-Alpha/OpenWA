import { Module } from '@nestjs/common';
import { MessageModule } from '../message/message.module';
import { GroupController } from './group.controller';
import { GroupService } from './group.service';
import { WorkerModule } from '../worker/worker.module';

@Module({
  imports: [MessageModule, WorkerModule],
  controllers: [GroupController],
  providers: [GroupService],
  exports: [GroupService],
})
export class GroupModule {}
