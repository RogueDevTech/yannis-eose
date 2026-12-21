import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { FormViewController } from './form-view.controller';
import { MarketingService } from './marketing.service';
import { AdSpendComplianceService } from './ad-spend-compliance.service';
import { FormNoOrdersAlertService } from './form-no-orders-alert.service';
import { BranchesModule } from '../branches/branches.module';
import { SettingsModule } from '../settings/settings.module';
import { LedgerModule } from '../finance/ledger.module';

@Module({
  imports: [EventsModule, NotificationsModule, BranchesModule, SettingsModule, LedgerModule],
  controllers: [FormViewController],
  providers: [MarketingService, AdSpendComplianceService, FormNoOrdersAlertService],
  exports: [MarketingService],
})
export class MarketingModule {}
