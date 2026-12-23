import { Inject, Module, type MiddlewareConsumer, type NestModule, type OnModuleInit } from '@nestjs/common';
import { TrpcMiddleware } from './trpc.middleware';
import { OrdersModule } from '../orders/orders.module';
import { OrdersService } from '../orders/orders.service';
import { CsOrderRoutingService } from '../orders/cs-order-routing.service';
import { TestOrderPurgeService } from '../orders/test-order-purge.service';
import { FollowUpConfigService } from '../orders/follow-up-config.service';
import {
  setOrdersCacheService,
  setOrdersService,
  setVoipService,
  setCsOrderRoutingService,
  setTestOrderPurgeService,
  setFollowUpConfigService,
} from './routers/orders.router';
import { UsersModule } from '../users/users.module';
import { UsersService } from '../users/users.service';
import { setUsersCacheService, setUsersService, setUsersSessionStore } from './routers/users.router';
import { ProductsModule } from '../products/products.module';
import { ProductsService } from '../products/products.service';
import { setProductsCacheService, setProductsService } from './routers/products.router';
import { ProductCategoriesService } from '../products/product-categories.service';
import { setProductCategoriesService } from './routers/product-categories.router';
import { InventoryModule } from '../inventory/inventory.module';
import { InventoryService } from '../inventory/inventory.service';
import { ShipmentsService } from '../inventory/shipments.service';
import { setInventoryService, setShipmentsService, setLogisticsServiceForInventory } from './routers/inventory.router';
import { LogisticsModule } from '../logistics/logistics.module';
import { LogisticsService } from '../logistics/logistics.service';
import { setLogisticsCacheService, setLogisticsService } from './routers/logistics.router';
import { MarketingModule } from '../marketing/marketing.module';
import { MarketingService } from '../marketing/marketing.service';
import { setMarketingService, setMarketingCacheService } from './routers/marketing.router';
import { FinanceModule } from '../finance/finance.module';
import { FinanceService } from '../finance/finance.service';
import { setFinanceService } from './routers/finance.router';
import { LedgerModule } from '../finance/ledger.module';
import { GeneralLedgerService } from '../finance/general-ledger.service';
import { AssetRegisterService } from '../finance/asset-register.service';
import { ExpenseSubmissionService } from '../finance/expense-submission.service';
import { BankReconciliationService } from '../finance/bank-reconciliation.service';
import { setGeneralLedgerService, setAssetRegisterService, setExpenseSubmissionService, setBankReconciliationService } from './routers/general-ledger.router';
import { HrModule } from '../hr/hr.module';
import { HrService } from '../hr/hr.service';
import { PayrollBatchService } from '../hr/payroll-batch.service';
import { PayrollConfigService } from '../hr/payroll-config.service';
import { AttendanceService } from '../hr/attendance.service';
import { PayrollMetricsService } from '../hr/payroll-metrics.service';
import { setHrService, setPayrollBatchService, setPayrollConfigService, setPayrollMetricsService } from './routers/hr.router';
import { setAttendanceService } from './routers/attendance.router';
import { CurrenciesService } from '../currencies/currencies.service';
import { setCurrenciesService } from './routers/currencies.router';
import { NotificationsModule } from '../notifications/notifications.module';
import { NotificationsService } from '../notifications/notifications.service';
import { PushSchedulerService } from '../notifications/push-scheduler.service';
import { setNotificationsService, setPushSchedulerService } from './routers/notifications.router';
import { AuditModule } from '../audit/audit.module';
import { AuditService } from '../audit/audit.service';
import { ImportHistoryService } from '../audit/import-history.service';
import { setAuditCacheService, setAuditService, setImportHistoryService } from './routers/audit.router';
import { VoipModule } from '../voip/voip.module';
import { VoipService } from '../voip/voip.service';
import { setDashboardServices } from './routers/dashboard.router';
import { setVoipServiceForRouter } from './routers/voip.router';
import { SettingsModule } from '../settings/settings.module';
import { SettingsService } from '../settings/settings.service';
import { setSettingsService, setSettingsDb } from './routers/settings.router';
import { setCartService } from './routers/cart.router';
import { CartModule } from '../cart/cart.module';
import { CartService } from '../cart/cart.service';
import { PermissionsModule } from '../permissions/permissions.module';
import { PermissionRequestsModule } from '../permission-requests/permission-requests.module';
import { PermissionRequestsService } from '../permission-requests/permission-requests.service';
import { setPermissionRequestsService } from './routers/permission-requests.router';
import {
  setBranchesDb,
  setBranchesCacheService,
  setBranchesSessionStore,
  setBranchesNotificationsService,
  setBranchTeamsService,
  setBranchesSettingsService,
} from './routers/branches.router';
import { BranchesModule } from '../branches/branches.module';
import { BranchTeamsService } from '../branches/branch-teams.service';
import { setMessagingDb, setMessagingCacheService } from './routers/messaging.router';
import { DRIZZLE, DatabaseModule } from '../database/database.module';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { db as schema } from '@yannis/shared';
import { SessionStoreService } from '../auth/session-store.service';
import { AuthModule } from '../auth/auth.module';
import { CacheModule } from '../common/cache/cache.module';
import { CacheService } from '../common/cache/cache.service';
import { setCacheService } from './routers/dashboard.router';
import { ReportsModule } from '../reports/reports.module';
import { ReportsService } from '../reports/reports.service';
import { setReportsService } from './routers/reports.router';
import { setRoleTemplatesCacheService, setRoleTemplatesService } from './routers/role-templates.router';
import { RoleTemplatesService } from '../permissions/role-templates.service';
import { setPermissionsCacheService, setPermissionsDb } from './routers/permissions.router';
import { OnboardingModule } from '../onboarding/onboarding.module';
import { OnboardingService } from '../onboarding/onboarding.service';
import { setOnboardingService } from './routers/onboarding.router';
import { setSettingsCacheService, setDuplicateRulesService } from './routers/settings.router';
import { DuplicateRulesService } from '../settings/duplicate-rules.service';
import { CartOrdersModule } from '../cart-orders/cart-orders.module';
import { CartOrdersService } from '../cart-orders/cart-orders.service';
import { setCartOrdersService } from './routers/cart-orders.router';
import { UserFilterPreferencesModule } from '../user-filter-preferences/user-filter-preferences.module';
import { UserFilterPreferencesService } from '../user-filter-preferences/user-filter-preferences.service';
import { setUserFilterPreferencesService } from './routers/user-filter-preferences.router';
import { AiAssistantModule } from '../ai-assistant/ai-assistant.module';
import { AiAssistantService } from '../ai-assistant/ai-assistant.service';
import { setAiAssistantService, setAiAssistantToolServices } from './routers/ai-assistant.router';
import { AutomationModule } from '../automation/automation.module';
import { AutomationService } from '../automation/automation.service';
import { TargetGroupService } from '../automation/target-group.service';
import { setAutomationService, setTargetGroupService } from './routers/automation.router';
import { setAutomationHookService } from '../automation/automation-hooks';
import { BulkImportService } from '../orders/bulk-import.service';
import { setBulkImportService } from './routers/bulk-import.router';

@Module({
  imports: [
    DatabaseModule,
    OrdersModule, UsersModule, ProductsModule, InventoryModule,
    LogisticsModule, MarketingModule, FinanceModule, LedgerModule, HrModule,
    NotificationsModule, AuditModule, VoipModule, SettingsModule, CartModule,
    PermissionsModule, PermissionRequestsModule,
    AuthModule,
    BranchesModule,
    CacheModule,
    ReportsModule,
    OnboardingModule,
    CartOrdersModule,
    UserFilterPreferencesModule,
    AiAssistantModule,
    AutomationModule,
  ],
  providers: [TrpcMiddleware, CurrenciesService],
})
export class TrpcModule implements NestModule, OnModuleInit {
  constructor(
    private readonly permissionRequestsService: PermissionRequestsService,
    private readonly ordersService: OrdersService,
    private readonly csOrderRoutingService: CsOrderRoutingService,
    private readonly testOrderPurgeService: TestOrderPurgeService,
    private readonly followUpConfigService: FollowUpConfigService,
    private readonly usersService: UsersService,
    private readonly productsService: ProductsService,
    private readonly productCategoriesService: ProductCategoriesService,
    private readonly inventoryService: InventoryService,
    private readonly shipmentsService: ShipmentsService,
    private readonly logisticsService: LogisticsService,
    private readonly marketingService: MarketingService,
    private readonly financeService: FinanceService,
    private readonly generalLedgerService: GeneralLedgerService,
    private readonly assetRegisterService: AssetRegisterService,
    private readonly expenseSubmissionService: ExpenseSubmissionService,
    private readonly bankReconciliationService: BankReconciliationService,
    private readonly hrService: HrService,
    private readonly payrollBatchService: PayrollBatchService,
    private readonly payrollConfigService: PayrollConfigService,
    private readonly payrollMetricsService: PayrollMetricsService,
    private readonly attendanceService: AttendanceService,
    private readonly currenciesService: CurrenciesService,
    private readonly notificationsService: NotificationsService,
    private readonly pushSchedulerService: PushSchedulerService,
    private readonly auditService: AuditService,
    private readonly importHistoryService: ImportHistoryService,
    private readonly voipService: VoipService,
    private readonly settingsService: SettingsService,
    private readonly duplicateRulesService: DuplicateRulesService,
    private readonly cartService: CartService,
    private readonly sessionStore: SessionStoreService,
    private readonly cacheService: CacheService,
    private readonly reportsService: ReportsService,
    private readonly branchTeamsService: BranchTeamsService,
    private readonly roleTemplatesService: RoleTemplatesService,
    private readonly onboardingService: OnboardingService,
    private readonly cartOrdersService: CartOrdersService,
    private readonly userFilterPreferencesService: UserFilterPreferencesService,
    private readonly aiAssistantService: AiAssistantService,
    private readonly automationService: AutomationService,
    private readonly targetGroupService: TargetGroupService,
    private readonly bulkImportService: BulkImportService,
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
  ) {}

  onModuleInit() {
    // Inject NestJS service instances into tRPC routers
    setPermissionRequestsService(this.permissionRequestsService);
    setOrdersService(this.ordersService);
    setCsOrderRoutingService(this.csOrderRoutingService);
    setTestOrderPurgeService(this.testOrderPurgeService);
    setFollowUpConfigService(this.followUpConfigService);
    setOrdersCacheService(this.cacheService);
    setUsersService(this.usersService);
    setUsersSessionStore(this.sessionStore);
    setUsersCacheService(this.cacheService);
    setProductsService(this.productsService);
    setProductsCacheService(this.cacheService);
    setMarketingCacheService(this.cacheService);
    setProductCategoriesService(this.productCategoriesService);
    setInventoryService(this.inventoryService);
    setShipmentsService(this.shipmentsService);
    setLogisticsServiceForInventory(this.logisticsService);
    setLogisticsService(this.logisticsService);
    setLogisticsCacheService(this.cacheService);
    setMarketingService(this.marketingService);
    setFinanceService(this.financeService);
    setGeneralLedgerService(this.generalLedgerService);
    setAssetRegisterService(this.assetRegisterService);
    setExpenseSubmissionService(this.expenseSubmissionService);
    setBankReconciliationService(this.bankReconciliationService);
    setHrService(this.hrService);
    setPayrollBatchService(this.payrollBatchService);
    setPayrollConfigService(this.payrollConfigService);
    setAttendanceService(this.attendanceService);
    setCurrenciesService(this.currenciesService);
    setPayrollMetricsService(this.payrollMetricsService);
    setNotificationsService(this.notificationsService);
    setAutomationService(this.automationService);
    setTargetGroupService(this.targetGroupService);
    setBulkImportService(this.bulkImportService);
    setAutomationHookService(this.automationService);
    setPushSchedulerService(this.pushSchedulerService);
    setAuditService(this.auditService);
    setImportHistoryService(this.importHistoryService);
    setAuditCacheService(this.cacheService);
    setAuditCacheService(this.cacheService);
    setVoipService(this.voipService);
    setVoipServiceForRouter(this.voipService);
    setSettingsService(this.settingsService);
    setSettingsDb(this.db as Parameters<typeof setSettingsDb>[0]);
    setSettingsCacheService(this.cacheService);
    setDuplicateRulesService(this.duplicateRulesService);
    setCartService(this.cartService);
    setBranchesDb(this.db as Parameters<typeof setBranchesDb>[0]);
    setBranchesCacheService(this.cacheService);
    setBranchTeamsService(this.branchTeamsService);
    setBranchesSessionStore(this.sessionStore);
    setBranchesNotificationsService(this.notificationsService);
    setBranchesSettingsService(this.settingsService);
    setMessagingDb(this.db as Parameters<typeof setMessagingDb>[0]);
    setMessagingCacheService(this.cacheService);
    setDashboardServices({
      orders: this.ordersService,
      finance: this.financeService,
      marketing: this.marketingService,
      hr: this.hrService,
      inventory: this.inventoryService,
    });
    setCacheService(this.cacheService);
    setReportsService(this.reportsService);
    setRoleTemplatesService(this.roleTemplatesService);
    setRoleTemplatesCacheService(this.cacheService);
    setPermissionsDb(this.db as Parameters<typeof setPermissionsDb>[0]);
    setPermissionsCacheService(this.cacheService);
    setOnboardingService(this.onboardingService);
    setCartOrdersService(this.cartOrdersService);
    setUserFilterPreferencesService(this.userFilterPreferencesService);
    setAiAssistantService(this.aiAssistantService);
    setAiAssistantToolServices({
      ordersService: this.ordersService,
      financeService: this.financeService,
      marketingService: this.marketingService,
      inventoryService: this.inventoryService,
      logisticsService: this.logisticsService,
      usersService: this.usersService,
      productsService: this.productsService,
    });
  }

  configure(consumer: MiddlewareConsumer) {
    consumer.apply(TrpcMiddleware).forRoutes('/trpc');
  }
}
