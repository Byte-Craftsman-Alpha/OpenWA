import { Module } from '@nestjs/common';
import { WorkerController } from './worker.controller';
import { WorkerBridgeService } from './worker-bridge.service';

@Module({
  controllers: [WorkerController],
  providers: [WorkerBridgeService],
  exports: [WorkerBridgeService],
})
export class WorkerModule {}
