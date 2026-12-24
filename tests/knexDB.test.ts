import { KnexAdapter } from './../src';
import { AppContext, DB_TABLES_SCHEMA, IDbTableSchema, IQuery, UsersData } from 'umbot';
import { DbMessageHistoryStore, MESSAGE_HISTORY_TABLE } from 'umbot/extPlugins';
import type { Knex } from 'knex';

const emptyQuery = (tableName: string, primaryKeyName: string | null = 'id'): IQuery => ({
    tableName,
    query: null,
    data: null,
    primaryKeyName,
    rules: [],
});

describe('KnexAdapter', () => {
    let adapter: KnexAdapter;
    let mockAppContext: AppContext;

    const getDb = (): Knex => (adapter as unknown as { db: Knex }).db;

    beforeEach(() => {
        adapter = new KnexAdapter();
        mockAppContext = {
            appConfig: {
                db: {
                    host: 'localhost',
                    user: 'test',
                    pass: 'test',
                    database: ':memory:',
                    options: { client: 'better-sqlite3' },
                },
            },
            database: { databaseInfo: {} },
            databaseLifecycle: {
                register: jest.fn(),
                detach: jest.fn(),
                close: jest.fn(),
            },
            log: jest.fn(),
            logError: jest.fn(),
        } as unknown as AppContext;
    });

    afterEach(async () => {
        await adapter.destroy();
    });

    describe('init & connect', () => {
        it('должен успешно инициализировать и подключиться к in-memory SQLite', async () => {
            adapter.init(mockAppContext);
            const result = await adapter.connect();
            expect(result).toBe(true);
            expect(mockAppContext.log).toHaveBeenCalledWith(
                expect.stringContaining('Успешное подключение'),
            );
        });

        it('должен вернуть false при отсутствии конфигурации', async () => {
            mockAppContext.appConfig.db = undefined as unknown as AppContext['appConfig']['db'];
            adapter.init(mockAppContext);
            const result = await adapter.connect();
            expect(result).toBe(false);
            expect(mockAppContext.logError).toHaveBeenCalled();
        });

        it('должен сохранить подключение в databaseInfo и очистить его при destroy', async () => {
            adapter.init(mockAppContext);
            await adapter.connect();
            const dbInfo = mockAppContext.database.databaseInfo as { connection?: unknown };
            expect(dbInfo.connection).toBeDefined();
            expect(await adapter.isConnected()).toBe(true);

            await adapter.destroy();
            expect(dbInfo.connection).toBeUndefined();
            expect(await adapter.isConnected()).toBe(false);
        });

        it('не должен терять connection-опции драйвера для SQLite', async () => {
            mockAppContext.appConfig.db!.database = 'ignored.sqlite';
            mockAppContext.appConfig.db!.options = {
                client: 'better-sqlite3',
                connection: { filename: ':memory:' },
            };
            adapter.init(mockAppContext);
            expect(await adapter.connect()).toBe(true);

            const config = (mockAppContext.database.databaseInfo as { config?: Knex.Config })
                .config;
            expect((config?.connection as { filename: string }).filename).toBe(':memory:');
        });

        it('SQLite по умолчанию работает через одно соединение, свой пул сохраняется', async () => {
            const poolOf = (): Knex.Config['pool'] =>
                (mockAppContext.database.databaseInfo as { config?: Knex.Config }).config?.pool;
            adapter.init(mockAppContext);
            await adapter.connect();
            expect(poolOf()).toEqual({ min: 1, max: 1 });

            mockAppContext.appConfig.db!.options = {
                client: 'better-sqlite3',
                pool: { min: 0, max: 3 },
            };
            await adapter.connect();
            expect(poolOf()).toEqual({ min: 0, max: 3 });
        });
    });

    describe('CRUD операции', () => {
        beforeEach(async () => {
            adapter.init(mockAppContext);
            await adapter.connect();
            const db = getDb();
            await db.schema.dropTableIfExists('users');
            await db.schema.createTable('users', (table) => {
                table.increments('id').primary();
                table.string('name');
                table.integer('age');
            });
        });

        it('_insert должен вернуть true при успешной вставке', async () => {
            const result = await adapter._insert({
                ...emptyQuery('users'),
                data: { name: 'John' },
            });
            expect(result).toBe(true);
        });

        it('_insert должен вернуть false, если данных нет', async () => {
            expect(await adapter._insert(emptyQuery('users'))).toBe(false);
        });

        it('_insert при дубликате ключа возвращает false и не перезаписывает запись', async () => {
            await getDb()('users').insert({ id: 1, name: 'First' });
            expect(
                await adapter._insert({ ...emptyQuery('users'), data: { id: 1, name: 'Second' } }),
            ).toBe(false);
            expect(await getDb()('users').where({ id: 1 }).first()).toMatchObject({
                name: 'First',
            });
        });

        it('сбой вставки не вызывает повторное чтение (insertFailed)', async () => {
            const selectSpy = jest.spyOn(adapter, '_select');
            const res = await adapter.save(
                { ...emptyQuery('missing_table'), query: { id: 1 }, data: { id: 1 } },
                true,
            );
            expect(res).toBe(false);
            expect(selectSpy).not.toHaveBeenCalled();
        });

        it('_insert не должен падать на полях со значением undefined', async () => {
            const result = await adapter._insert({
                ...emptyQuery('users'),
                data: { name: 'John', age: undefined },
            });
            expect(result).toBe(true);
        });

        it('_select должен вернуть данные', async () => {
            await adapter._insert({ ...emptyQuery('users'), data: { name: 'John' } });
            const result = await adapter._select(emptyQuery('users'), { name: 'John' }, false);
            expect(result.status).toBe(true);
            expect(result.data).toHaveLength(1);
            expect((result.data as Record<string, unknown>[])[0].name).toBe('John');
        });

        it('_select(isOne) должен вернуть саму запись, а не массив', async () => {
            await adapter._insert({ ...emptyQuery('users'), data: { name: 'John' } });
            const result = await adapter._select(emptyQuery('users'), { name: 'John' }, true);
            expect(result.status).toBe(true);
            expect(Array.isArray(result.data)).toBe(false);
            expect((result.data as Record<string, unknown>).name).toBe('John');
        });

        it('_select должен вернуть status: false, если записей нет', async () => {
            expect(
                (await adapter._select(emptyQuery('users'), { name: 'Nope' }, true)).status,
            ).toBe(false);
            expect(
                (await adapter._select(emptyQuery('users'), { name: 'Nope' }, false)).status,
            ).toBe(false);
        });

        it('_update должен обновить запись по условию', async () => {
            await adapter._insert({ ...emptyQuery('users'), data: { name: 'John' } });
            const result = await adapter._update({
                ...emptyQuery('users'),
                query: { id: 1 },
                data: { name: 'Jane' },
            });
            expect(result).toBe(true);

            const selectRes = await adapter._select(emptyQuery('users'), { id: 1 }, true);
            expect((selectRes.data as Record<string, unknown>).name).toBe('Jane');
        });

        it('_update должен отказаться работать без WHERE', async () => {
            await adapter._insert({ ...emptyQuery('users'), data: { name: 'John' } });
            const result = await adapter._update({
                ...emptyQuery('users'),
                query: {},
                data: { name: 'Hacked' },
            });
            expect(result).toBe(false);

            const selectRes = await adapter._select(emptyQuery('users'), { id: 1 }, true);
            expect((selectRes.data as Record<string, unknown>).name).toBe('John');
        });

        it('_remove должен удалить запись', async () => {
            await adapter._insert({ ...emptyQuery('users'), data: { name: 'ToDelete' } });
            const result = await adapter._remove({
                ...emptyQuery('users'),
                query: { name: 'ToDelete' },
            });
            expect(result).toBe(true);

            const selectRes = await adapter._select(
                emptyQuery('users'),
                { name: 'ToDelete' },
                false,
            );
            expect(selectRes.status).toBe(false);
        });

        it('_remove должен отказаться работать без WHERE', async () => {
            await adapter._insert({ ...emptyQuery('users'), data: { name: 'Keep' } });
            expect(await adapter._remove({ ...emptyQuery('users'), query: {} })).toBe(false);

            const selectRes = await adapter._select(emptyQuery('users'), null, false);
            expect(selectRes.status).toBe(true);
        });

        describe('операторы условий', () => {
            beforeEach(async () => {
                await adapter._insert({
                    ...emptyQuery('users'),
                    data: { name: 'Alice', age: 17 },
                });
                await adapter._insert({ ...emptyQuery('users'), data: { name: 'Bob', age: 25 } });
                await adapter._insert({ ...emptyQuery('users'), data: { name: 'Carl', age: 40 } });
            });

            const names = (res: { data?: unknown }): string[] =>
                (res.data as Record<string, unknown>[]).map((row) => row.name as string).sort();

            it('$gt/$gte/$lt/$lte', async () => {
                expect(
                    names(await adapter._select(emptyQuery('users'), { age: { $gt: 17 } }, false)),
                ).toEqual(['Bob', 'Carl']);
                expect(
                    names(await adapter._select(emptyQuery('users'), { age: { $gte: 25 } }, false)),
                ).toEqual(['Bob', 'Carl']);
                expect(
                    names(await adapter._select(emptyQuery('users'), { age: { $lt: 25 } }, false)),
                ).toEqual(['Alice']);
                expect(
                    names(await adapter._select(emptyQuery('users'), { age: { $lte: 25 } }, false)),
                ).toEqual(['Alice', 'Bob']);
            });

            it('$ne и $in/$nin', async () => {
                expect(
                    names(await adapter._select(emptyQuery('users'), { age: { $ne: 25 } }, false)),
                ).toEqual(['Alice', 'Carl']);
                expect(
                    names(
                        await adapter._select(
                            emptyQuery('users'),
                            { name: { $in: ['Alice', 'Carl'] } },
                            false,
                        ),
                    ),
                ).toEqual(['Alice', 'Carl']);
                expect(
                    names(
                        await adapter._select(
                            emptyQuery('users'),
                            { name: { $nin: ['Alice', 'Carl'] } },
                            false,
                        ),
                    ),
                ).toEqual(['Bob']);
            });

            it('составное условие: несколько операторов на одно поле', async () => {
                expect(
                    names(
                        await adapter._select(
                            emptyQuery('users'),
                            { age: { $gt: 17, $lt: 40 } },
                            false,
                        ),
                    ),
                ).toEqual(['Bob']);
            });

            it('неизвестный оператор отклоняет запрос', async () => {
                const res = await adapter._select(
                    emptyQuery('users'),
                    { age: { $regex: '.*' } },
                    false,
                );
                expect(res.status).toBe(false);
                expect(mockAppContext.logError).toHaveBeenCalledWith(
                    expect.stringContaining('Неизвестный оператор'),
                    expect.anything(),
                );
            });

            it('$in без массива отклоняет запрос', async () => {
                const res = await adapter._select(emptyQuery('users'), { age: { $in: 25 } }, false);
                expect(res.status).toBe(false);
            });

            it('операторы работают в UPDATE и DELETE', async () => {
                expect(
                    await adapter._update({
                        ...emptyQuery('users'),
                        query: { age: { $lt: 18 } },
                        data: { name: 'Minor' },
                    }),
                ).toBe(true);
                expect(
                    names(await adapter._select(emptyQuery('users'), { name: 'Minor' }, false)),
                ).toEqual(['Minor']);

                expect(
                    await adapter._remove({
                        ...emptyQuery('users'),
                        query: { age: { $gte: 40 } },
                    }),
                ).toBe(true);
                expect(
                    (await adapter._select(emptyQuery('users'), { name: 'Carl' }, true)).status,
                ).toBe(false);
            });

            it('undefined в условии отклоняет запрос', async () => {
                const res = await adapter._update({
                    ...emptyQuery('users'),
                    query: { id: undefined },
                    data: { name: 'Hacked' },
                });
                expect(res).toBe(false);
            });

            it('запрещённые ключи отклоняются', async () => {
                const where = Object.defineProperty({}, '__proto__', {
                    value: 'x',
                    enumerable: true,
                }) as Record<string, unknown>;
                const res = await adapter._select(emptyQuery('users'), where, false);
                expect(res.status).toBe(false);
            });
        });
    });

    describe('_query', () => {
        beforeEach(async () => {
            adapter.init(mockAppContext);
            await adapter.connect();
            await getDb().schema.createTable('users', (table) => {
                table.increments('id').primary();
                table.string('name');
            });
        });

        it('должен отдать данные из callback', async () => {
            await adapter._insert({ ...emptyQuery('users'), data: { name: 'John' } });
            const res = await adapter.query(async (_client, db) => ({
                status: true,
                data: await db('users').select('name'),
            }));
            expect(res).toEqual([{ name: 'John' }]);
        });

        it('должен вернуть null при status: false', async () => {
            const res = await adapter.query(async () => ({ status: false, error: 'boom' }));
            expect(res).toBeNull();
        });

        it('должен вернуть null, если callback бросил исключение', async () => {
            const res = await adapter.query(async () => {
                throw new Error('boom');
            });
            expect(res).toBeNull();
        });
    });

    describe('интеграция с моделями umbot', () => {
        beforeEach(async () => {
            adapter.init(mockAppContext);
            await adapter.connect();
            expect(await adapter.ensureSchema(DB_TABLES_SCHEMA)).toBe(true);
        });

        it('whereOne должен наполнить state модели полями записи', async () => {
            await getDb()('UsersData').insert({
                userId: 'u1',
                platform: 'unknown',
                meta: '{}',
                data: '{"a":1}',
            });

            const model = new UsersData(mockAppContext);
            expect(await model.whereOne({ userId: 'u1' })).toBe(true);
            expect(model.userId).toBe('u1');
            expect(model.data).toEqual({ a: 1 });
        });

        it('save должен вставить новую запись и затем обновить её', async () => {
            const model = new UsersData(mockAppContext);
            model.userId = 'u2';
            model.data = { progress: 1 };
            expect(await model.save()).toBe(true);

            const inserted = await getDb()('UsersData').where({ userId: 'u2' }).first();
            expect(inserted.data).toBe('{"progress":1}');

            model.data = { progress: 2 };
            expect(await model.save()).toBe(true);

            const rows = await getDb()('UsersData').where({ userId: 'u2' });
            expect(rows).toHaveLength(1);
            expect(rows[0].data).toBe('{"progress":2}');
        });

        it('DbMessageHistoryStore создаёт MessageHistory и работает через неё', async () => {
            const store = new DbMessageHistoryStore(mockAppContext);
            const scope = { platform: 'telegram', conversationKey: '42' };
            await store.append(scope, [
                { id: 'm1', role: 'user', text: 'привет', at: 1000 },
                { id: 'm2', role: 'assistant', text: 'ответ', at: 2000 },
            ]);

            const page = await store.list(scope);
            expect(page.messages.map((message) => message.text)).toEqual(['привет', 'ответ']);
            expect(await store.delete(scope, 'm1')).toBe(true);
            expect((await store.list(scope)).messages.map((message) => message.id)).toEqual(['m2']);
            // Другая платформа/разговор не видит чужие записи
            expect((await store.list({ platform: 'vk', conversationKey: '42' })).messages).toEqual(
                [],
            );
        });
    });

    describe('ensureSchema', () => {
        const indexNames = async (table: string): Promise<string[]> => {
            const rows: { name: string }[] = await getDb().raw(`PRAGMA index_list('${table}')`);
            return rows.map((row) => row.name);
        };

        beforeEach(async () => {
            adapter.init(mockAppContext);
            await adapter.connect();
        });

        it('создаёт встроенные таблицы с колонками из схемы umbot', async () => {
            expect(await adapter.ensureSchema(DB_TABLES_SCHEMA)).toBe(true);
            for (const table of DB_TABLES_SCHEMA) {
                const columns = await getDb()(table.tableName).columnInfo();
                expect(Object.keys(columns).sort()).toEqual(Object.keys(table.fields).sort());
            }
        });

        it('ключ UsersData — userId + platform: один userId на двух платформах хранится отдельно', async () => {
            await adapter.ensureSchema(DB_TABLES_SCHEMA);
            for (const platform of ['telegram', 'vk']) {
                const model = new UsersData(mockAppContext);
                model.userId = '42';
                model.platform = platform;
                model.data = { from: platform };
                expect(await model.save(true)).toBe(true);
            }
            const rows = await getDb()('UsersData').where({ userId: '42' }).orderBy('platform');
            expect(rows.map((row) => row.data)).toEqual(['{"from":"telegram"}', '{"from":"vk"}']);

            const duplicate = emptyQuery('UsersData', 'userId');
            duplicate.data = { userId: '42', platform: 'vk' };
            expect(await adapter.insert(duplicate)).toBe(false);
        });

        it('создаёт индекс поиска токенов, но не дублирует ключ индексом', async () => {
            await adapter.ensureSchema(DB_TABLES_SCHEMA);
            expect(await indexNames('ImageTokens')).toContain('umbot_ImageTokens_platform_path');
            expect(await indexNames('SoundTokens')).toContain('umbot_SoundTokens_platform_path');
            expect(await indexNames('UsersData')).not.toContain('umbot_UsersData_userId_platform');
        });

        it('повторный вызов ничего не ломает и сохраняет данные', async () => {
            await adapter.ensureSchema(DB_TABLES_SCHEMA);
            await getDb()('ImageTokens').insert({
                imageToken: 't1',
                path: '/a.png',
                platform: 'vk',
            });
            expect(await adapter.ensureSchema(DB_TABLES_SCHEMA)).toBe(true);
            expect(await getDb()('ImageTokens').count({ cnt: '*' })).toEqual([{ cnt: 1 }]);
        });

        it('лениво создаёт таблицу MessageHistory истории сообщений umbot 3.2', async () => {
            expect(await adapter.ensureSchema([MESSAGE_HISTORY_TABLE])).toBe(true);
            const columns = await getDb()('MessageHistory').columnInfo();
            expect(Object.keys(columns).sort()).toEqual(
                Object.keys(MESSAGE_HISTORY_TABLE.fields).sort(),
            );
            expect(await indexNames('MessageHistory')).toContain(
                'umbot_MessageHistory_platform_conversationId_at',
            );
            await getDb()('MessageHistory').insert({
                id: 'h1',
                platform: 'telegram',
                conversationId: '42',
                role: 'user',
                text: 'привет',
                at: new Date().toISOString(),
                eventType: 'message',
                messageId: '1',
                payload: '{}',
            });
            expect(await getDb()('MessageHistory').count({ cnt: '*' })).toEqual([{ cnt: 1 }]);
        });

        it('повторный вызов с подмножеством таблиц не ломает подготовленные ранее', async () => {
            await adapter.ensureSchema(DB_TABLES_SCHEMA);
            expect(await adapter.ensureSchema([MESSAGE_HISTORY_TABLE])).toBe(true);
            expect(await getDb().schema.hasTable('DocumentTokens')).toBe(true);
            expect(await getDb().schema.hasTable('MessageHistory')).toBe(true);
        });

        it('удаляет строки DocumentTokens с истёкшим expiresAt при подготовке схемы', async () => {
            await adapter.ensureSchema(DB_TABLES_SCHEMA);
            await getDb()('DocumentTokens').insert([
                {
                    id: 'expired',
                    token: 'old-token',
                    expiresAt: new Date(Date.now() - 1000).toISOString(),
                },
                {
                    id: 'alive',
                    token: 'fresh-token',
                    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
                },
            ]);

            expect(await adapter.ensureSchema(DB_TABLES_SCHEMA)).toBe(true);
            const rows: { id: string }[] = await getDb()('DocumentTokens').select('id');
            expect(rows.map((row) => row.id)).toEqual(['alive']);
        });

        it('ttl.seconds учитывает задержку после значения поля', async () => {
            const table: IDbTableSchema = {
                tableName: 'Expiring',
                primaryKeyName: 'id',
                uniqueKeys: [],
                fields: {
                    id: { type: 'string', maxLength: 20 },
                    createdAt: { type: 'string', maxLength: 40 },
                },
                indexes: [],
                ttl: { field: 'createdAt', seconds: 60 },
            };
            await adapter.ensureSchema([table]);
            await getDb()('Expiring').insert([
                { id: 'old', createdAt: new Date(Date.now() - 120_000).toISOString() },
                { id: 'recent', createdAt: new Date(Date.now() - 30_000).toISOString() },
            ]);

            expect(await adapter.ensureSchema([table])).toBe(true);
            const rows: { id: string }[] = await getDb()('Expiring').select('id');
            expect(rows.map((row) => row.id)).toEqual(['recent']);
        });

        it('сбой очистки TTL не отменяет подготовку схемы', async () => {
            const table: IDbTableSchema = {
                tableName: 'BadTtl',
                primaryKeyName: 'id',
                uniqueKeys: [],
                fields: { id: { type: 'string', maxLength: 20 } },
                indexes: [],
                ttl: { field: 'missing', seconds: 0 },
            };

            expect(await adapter.ensureSchema([table])).toBe(true);
            expect(mockAppContext.logError).toHaveBeenCalledWith(
                'Knex: ensureSchema: не удалось удалить устаревшие строки таблицы "BadTtl"',
                expect.objectContaining({ error: expect.any(Error) }),
            );
        });

        it('в существующую таблицу добавляет недостающие колонки, не трогая данные', async () => {
            await getDb().schema.createTable('UsersData', (table) => {
                table.string('userId').primary();
                table.text('data');
            });
            await getDb()('UsersData').insert({ userId: 'old', data: 'keep' });

            expect(await adapter.ensureSchema(DB_TABLES_SCHEMA)).toBe(true);
            const columns = await getDb()('UsersData').columnInfo();
            expect(Object.keys(columns).sort()).toEqual(['data', 'meta', 'platform', 'userId']);
            expect(await getDb()('UsersData').where({ userId: 'old' }).first()).toMatchObject({
                data: 'keep',
            });
        });

        it('options.ensureSchema: false — таблицы не создаются', async () => {
            mockAppContext.appConfig.db!.options = {
                client: 'better-sqlite3',
                ensureSchema: false,
            };
            expect(await adapter.ensureSchema(DB_TABLES_SCHEMA)).toBe(true);
            expect(await getDb().schema.hasTable('UsersData')).toBe(false);
        });

        it('параллельный старт: таблицу уже создал другой инстанс', async () => {
            const realDb = getDb();
            const table: IDbTableSchema = {
                tableName: 'RaceTable',
                primaryKeyName: 'id',
                uniqueKeys: [],
                fields: { id: { type: 'string', maxLength: 20 } },
                indexes: [],
            };
            const fakeDb = Object.assign(
                (): { columnInfo: () => Promise<Record<string, unknown>> } => ({
                    columnInfo: async () => ({ id: {} }),
                }),
                {
                    schema: {
                        hasTable: jest.fn<Promise<boolean>, [string]>().mockResolvedValue(false),
                        createTable: jest.fn().mockRejectedValue(new Error('table already exists')),
                    },
                },
            );
            (adapter as unknown as { db?: unknown }).db = fakeDb;
            try {
                expect(await adapter.ensureSchema([table])).toBe(true);
                expect(fakeDb.schema.createTable).toHaveBeenCalled();
            } finally {
                (adapter as unknown as { db?: unknown }).db = realDb;
            }
        });

        it('ошибка создания таблицы не принимается за параллельный старт', async () => {
            const realDb = getDb();
            const table: IDbTableSchema = {
                tableName: 'BrokenTable',
                primaryKeyName: 'id',
                uniqueKeys: [],
                fields: { id: { type: 'string', maxLength: 20 } },
                indexes: [],
            };
            const fakeDb = Object.assign(
                (): { columnInfo: () => Promise<Record<string, unknown>> } => ({
                    columnInfo: async () => ({}),
                }),
                {
                    schema: {
                        hasTable: jest.fn().mockResolvedValue(false),
                        createTable: jest.fn().mockRejectedValue(new Error('permission denied')),
                    },
                },
            );
            (adapter as unknown as { db?: unknown }).db = fakeDb;
            try {
                expect(await adapter.ensureSchema([table])).toBe(false);
                expect(mockAppContext.logError).toHaveBeenCalledWith(
                    'Knex: ensureSchema: не удалось подготовить таблицы',
                    expect.objectContaining({ error: expect.any(Error) }),
                );
            } finally {
                (adapter as unknown as { db?: unknown }).db = realDb;
            }
        });

        it('параллельный старт: колонки уже добавил другой инстанс', async () => {
            const realDb = getDb();
            const table: IDbTableSchema = {
                tableName: 'RaceColumns',
                primaryKeyName: 'id',
                uniqueKeys: [],
                fields: {
                    id: { type: 'string', maxLength: 20 },
                    extra: { type: 'text' },
                },
                indexes: [],
            };
            let filled = false;
            const fakeDb = Object.assign(
                (): { columnInfo: () => Promise<Record<string, unknown>> } => ({
                    columnInfo: async () => (filled ? { id: {}, extra: {} } : { id: {} }),
                }),
                {
                    schema: {
                        hasTable: jest.fn().mockResolvedValue(true),
                        alterTable: jest.fn().mockImplementation(async () => {
                            filled = true;
                            throw new Error('duplicate column name: extra');
                        }),
                    },
                },
            );
            (adapter as unknown as { db?: unknown }).db = fakeDb;
            try {
                expect(await adapter.ensureSchema([table])).toBe(true);
                expect(fakeDb.schema.alterTable).toHaveBeenCalled();
            } finally {
                (adapter as unknown as { db?: unknown }).db = realDb;
            }
        });

        it('пустой список таблиц — true без запросов', async () => {
            expect(await adapter.ensureSchema([])).toBe(true);
        });

        it('смена адаптера: destroy старого не стирает databaseInfo нового', async () => {
            const first = new KnexAdapter();
            first.init(mockAppContext);
            await first.connect();
            const oldInfo = mockAppContext.database.databaseInfo as { connection?: unknown };

            const second = new KnexAdapter();
            second.init(mockAppContext);
            await second.connect();
            const newInfo = mockAppContext.database.databaseInfo as { connection?: unknown };

            await first.destroy();
            expect(oldInfo.connection).toBeUndefined();
            expect(newInfo.connection).toBeDefined();
            await second.destroy();
        });

        it('без подключения и при ошибке DDL возвращает false и пишет в лог', async () => {
            const db = getDb();
            (adapter as unknown as { db?: unknown }).db = undefined;
            expect(await adapter.ensureSchema(DB_TABLES_SCHEMA)).toBe(false);

            (adapter as unknown as { db?: unknown }).db = {
                schema: {
                    hasTable: (): Promise<boolean> =>
                        Promise.reject(new Error('permission denied')),
                },
            };
            expect(await adapter.ensureSchema(DB_TABLES_SCHEMA)).toBe(false);
            expect(mockAppContext.logError).toHaveBeenCalledWith(
                'Knex: ensureSchema: не удалось подготовить таблицы',
                expect.objectContaining({ error: expect.any(Error) }),
            );
            (adapter as unknown as { db?: unknown }).db = db;
        });
    });

    describe('validate', () => {
        it('должен обрезать строку согласно rules и не искажать кавычки', () => {
            const query: IQuery = {
                ...emptyQuery('users'),
                rules: [{ name: ['name'], type: 'string', max: 5 }],
            };
            const element = { name: "O'Connor LongName" };
            const result = adapter.validate(query, element);
            // Значения уходят биндингами Knex, поэтому кавычка не удваивается.
            expect(result.name).toBe("O'...");
        });

        it('не должен трогать поля, которых нет в данных', () => {
            const query: IQuery = {
                ...emptyQuery('users'),
                rules: [
                    { name: ['name'], type: 'string', max: 5 },
                    { name: ['age'], type: 'integer' },
                ],
            };
            const result = adapter.validate(query, { other: 1 });
            expect('name' in result).toBe(false);
            expect('age' in result).toBe(false);
        });
    });
});
