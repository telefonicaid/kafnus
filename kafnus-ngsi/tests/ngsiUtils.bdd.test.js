/*
 * Copyright 2026 Telefónica Soluciones de Informática y Comunicaciones de España, S.A.U.
 *
 * This file is part of kafnus
 *
 * kafnus is free software: you can redistribute it and/or
 * modify it under the terms of the GNU Affero General Public License as
 * published by the Free Software Foundation, either version 3 of the
 * License, or (at your option) any later version.
 *
 * kafnus is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero
 * General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with kafnus. If not, see http://www.gnu.org/licenses/.
 */

const {
    toWktGeometry,
    toWkbStructFromWkt,
    inferFieldType,
    toKafnusConnectSchema,
    buildKafkaKey
} = require('../lib/utils/ngsiUtils');

jest.mock('../lib/utils/logger', () => ({
    getBasicLogger: () => ({
        error: () => {},
        warn: (...args) => console.warn(...args),
        info: (...args) => console.log(...args)
    })
}));

describe('ngsiUtils.js', () => {
    describe('toWktGeometry (BDD)', () => {
        test('Given a geo:point string, When converting, Then returns valid POINT WKT', () => {
            const wkt = toWktGeometry('geo:point', '40.4,-3.7');
            expect(wkt).toBe('POINT (-3.7 40.4)');
        });

        test('Given a geo:polygon array, When converting, Then returns valid POLYGON WKT', () => {
            const wkt = toWktGeometry('geo:polygon', ['40.4,-3.7', '41,-3.5', '40.5,-3.6']);
            expect(wkt).toMatch(/^POLYGON/);
        });

        test('Given an unknown type, When converting, Then returns null', () => {
            expect(toWktGeometry('geo:circle', '40.4,-3.7')).toBeNull();
        });
    });

    describe('toWkbStructFromWkt (BDD)', () => {
        test('Given a valid POINT WKT, When converting, Then returns struct with wkb + srid', () => {
            const result = toWkbStructFromWkt('POINT (10 20)', 'location');
            expect(result.schema.field).toBe('location');
            expect(result.schema.name).toBe('io.confluent.connect.jdbc.data.geometry.Geometry');
            expect(result.schema.fields).toEqual([
                { field: 'wkb', type: 'bytes' },
                { field: 'srid', type: 'int32' }
            ]);
            expect(result.payload.srid).toBe(4326);
            expect(typeof result.payload.wkb).toBe('string'); // base64
        });

        test('Given invalid WKT, When converting, Then returns null', () => {
            expect(toWkbStructFromWkt('INVALID', 'loc')).toBeNull();
        });
    });

    describe('inferFieldType (BDD)', () => {
        test('Given non-special attrType Float and string value, Then keeps string type', () => {
            const [t, v] = inferFieldType('temp', '3.14', 'Float');
            expect(t).toBe('string');
            expect(v).toBe('3.14');
        });

        test('Given non-special attrType Number and numeric value, Then generic number inference applies', () => {
            const [t, v] = inferFieldType('count', 100, 'Number');
            expect(t).toBe('double');
            expect(v).toBe(100);
        });

        test('Given DateTime string, When parsing, Then returns Kafka Timestamp type', () => {
            const [t, v] = inferFieldType('ts', '2020-01-01T00:00:00Z', 'DateTime');
            expect(typeof t).toBe('object');
            expect(t.type).toBe('int64');
            expect(typeof v).toBe('number');
        });
    });

    describe('toKafnusConnectSchema (BDD)', () => {
        const point = toWkbStructFromWkt('POINT (2 41)', 'point').payload;

        test('Given a simple entity, When building schema, Then payload includes recvtime', () => {
            const entity = { temperature: 21.5 };
            const result = toKafnusConnectSchema(entity, {}, { temperature: 'Float' });

            expect(result.schema.fields.some((f) => f.field === 'temperature')).toBe(true);
            expect(result.payload).toHaveProperty('recvtime');
        });

        test('Given an entity with recvtime, When building schema, Then it preserves the provided value once', () => {
            const entity = { temperature: 21.5, recvtime: '2025-06-26T12:45:00Z' };
            const result = toKafnusConnectSchema(entity, {}, { temperature: 'Float' });

            expect(result.payload.recvtime).toBe('2025-06-26T12:45:00Z');
            expect(result.schema.fields.filter((f) => f.field === 'recvtime')).toHaveLength(1);
        });

        test('Given an explicit recvtime argument and an entity without one, When building schema, Then it reuses that value verbatim', () => {
            const entity = { temperature: 21.5 };
            const result = toKafnusConnectSchema(entity, {}, { temperature: 'Float' }, '2025-06-26T12:45:00.123Z');

            expect(result.payload.recvtime).toBe('2025-06-26T12:45:00.123Z');
        });

        test.each([
            [
                'Geometry',
                'location',
                {
                    type: 'struct',
                    name: 'io.confluent.connect.jdbc.data.geometry.Geometry',
                    version: 1,
                    fields: [
                        { field: 'wkb', type: 'bytes' },
                        { field: 'srid', type: 'int32', optional: true }
                    ],
                    optional: false
                },
                point
            ],
            [
                'Geography',
                'geography',
                {
                    type: 'struct',
                    name: 'org.apache.kafka.connect.data.geometry.Geography',
                    version: 1,
                    fields: [
                        { field: 'wkb', type: 'bytes' },
                        { field: 'srid', type: 'int32', optional: true }
                    ],
                    optional: false
                },
                point
            ],
            [
                'Point',
                'point',
                {
                    type: 'struct',
                    name: 'io.confluent.connect.jdbc.data.geometry.Point',
                    version: 1,
                    fields: [
                        { field: 'x', type: 'double' },
                        { field: 'y', type: 'double' },
                        { field: 'wkb', type: 'bytes', optional: true },
                        { field: 'srid', type: 'int32', optional: true }
                    ],
                    optional: false
                },
                { x: 2, y: 41, ...point }
            ],
            [
                'ZonedTime',
                'zoned_time',
                {
                    type: 'string',
                    name: 'io.confluent.connect.jdbc.time.ZonedTime',
                    version: 1,
                    optional: false
                },
                '12:34:56.123+02:00'
            ],
            [
                'ZonedTimestamp',
                'zoned_timestamp',
                {
                    type: 'string',
                    name: 'io.confluent.connect.jdbc.time.ZonedTimestamp',
                    version: 1,
                    optional: false
                },
                '2025-05-15T12:34:56.123+02:00'
            ]
        ])('preserves the JDBC %s logical schema and value', (typeName, field, fieldSchema, value) => {
            const result = toKafnusConnectSchema(
                { [field]: value },
                { [field]: { field, ...fieldSchema } },
                {},
                '2025-06-26T12:45:00.123Z'
            );

            expect(result.schema.fields).toContainEqual({ field, ...fieldSchema });
            expect(result.payload[field]).toEqual(value);
        });
    });

    describe('buildKafkaKey (BDD)', () => {
        test('Given entity id, When building key, Then result is Buffer JSON with schema+payload', () => {
            const entity = { id: 'abc', type: 'Device', timeinstant: '2020-01-01T00:00:00Z' };
            const buf = buildKafkaKey(entity, ['id', 'type'], true);
            const parsed = JSON.parse(buf.toString('utf-8'));

            expect(parsed.payload.id).toBe('abc');
            expect(parsed.payload.type).toBe('Device');
            expect(parsed.payload).toHaveProperty('timeinstant');

            const timeinstantField = parsed.schema.fields.find((f) => f.field === 'timeinstant');
            expect(timeinstantField.optional).toBe(false);
        });

        test('Given entity without timeinstant, When building key, Then timeinstant field is optional and omitted from payload', () => {
            const entity = { id: 'abc', type: 'Device' };
            const buf = buildKafkaKey(entity, ['id', 'type'], true);
            const parsed = JSON.parse(buf.toString('utf-8'));

            expect(parsed.payload).not.toHaveProperty('timeinstant');

            const timeinstantField = parsed.schema.fields.find((f) => f.field === 'timeinstant');
            expect(timeinstantField.optional).toBe(true);
        });

        test('Given entity without timeinstant and requireTimeinstant, When building key, Then timeinstant stays required so the record goes to the DLQ (#354)', () => {
            const entity = { id: 'abc', type: 'Device' };
            const buf = buildKafkaKey(entity, ['id', 'type'], true, true);
            const parsed = JSON.parse(buf.toString('utf-8'));

            expect(parsed.payload).not.toHaveProperty('timeinstant');

            const timeinstantField = parsed.schema.fields.find((f) => f.field === 'timeinstant');
            expect(timeinstantField.optional).toBe(false);
        });
    });
});
