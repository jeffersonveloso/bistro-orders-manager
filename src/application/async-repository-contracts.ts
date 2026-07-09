import type { CatalogMappingRepository } from "@/src/application/catalog-mapping-service";
import type { KitchenManagementRepository } from "@/src/application/kitchen-management-service";
import type {
  ProductionRepository,
  ProviderSyncRepository,
} from "@/src/application/ports";

export type Awaitable<T> = T | Promise<T>;

type AsyncifyMethod<TValue> = TValue extends (...args: infer TArgs) => infer TResult
  ? (...args: TArgs) => Promise<Awaited<TResult>>
  : TValue;

type AsyncifyRepository<TRepository> = {
  [TKey in keyof TRepository]: AsyncifyMethod<TRepository[TKey]>;
};

type ProviderSyncRepositoryWithoutTransaction = Omit<
  ProviderSyncRepository,
  "runInTransaction"
>;

export type AsyncProductionRepository = AsyncifyRepository<ProductionRepository>;

export type AsyncCatalogMappingRepository =
  AsyncifyRepository<CatalogMappingRepository>;

export type AsyncKitchenManagementRepository =
  AsyncifyRepository<KitchenManagementRepository>;

export type AsyncProviderSyncRepositoryPort = AsyncifyRepository<
  ProviderSyncRepositoryWithoutTransaction
>;

export interface AsyncProviderSyncRepository
  extends AsyncProviderSyncRepositoryPort {
  withTransaction<TValue>(
    work: (
      repository: AsyncProviderSyncRepositoryPort,
    ) => Promise<TValue>,
  ): Promise<TValue>;
}

export function createAsyncProductionRepositoryContractView(
  repository: ProductionRepository,
): AsyncProductionRepository {
  return createAsyncContractView(repository);
}

export function createAsyncCatalogMappingRepositoryContractView(
  repository: CatalogMappingRepository,
): AsyncCatalogMappingRepository {
  return createAsyncContractView(repository);
}

export function createAsyncKitchenManagementRepositoryContractView(
  repository: KitchenManagementRepository,
): AsyncKitchenManagementRepository {
  return createAsyncContractView(repository);
}

export function createAsyncProviderSyncRepositoryPortContractView(
  repository: ProviderSyncRepositoryWithoutTransaction,
): AsyncProviderSyncRepositoryPort {
  return createAsyncContractView(repository);
}

function createAsyncContractView<TRepository extends object>(
  repository: TRepository,
): AsyncifyRepository<TRepository> {
  return new Proxy(repository, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);

      if (typeof value !== "function") {
        return value;
      }

      return (...args: unknown[]) => Promise.resolve(value.apply(target, args));
    },
  }) as AsyncifyRepository<TRepository>;
}
