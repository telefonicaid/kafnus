# Copyright 2026 Telefónica Soluciones de Informática y Comunicaciones de España, S.A.U.
#
# This file is part of kafnus
#
# kafnus is free software: you can redistribute it and/or
# modify it under the terms of the GNU Affero General Public License as
# published by the Free Software Foundation, either version 3 of the
# License, or (at your option) any later version.
#
# kafnus is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero
# General Public License for more details.
#
# You should have received a copy of the GNU Affero General Public License
# along with kafnus. If not, see http://www.gnu.org/licenses/.

import base64
import datetime
import json
import struct
import time
import uuid

import psycopg2
import pytest
import requests
from confluent_kafka import Producer

from common.config import DEFAULT_DB_CONFIG
from common.utils.wait_services import wait_for_connector


def _jdbc_field(field, type_, name=None, version=None, fields=None, optional=None):
    schema = {"field": field, "type": type_}
    if name:
        schema["name"] = name
    if version is not None:
        schema["version"] = version
    if fields is not None:
        schema["fields"] = fields
    if optional is not None:
        schema["optional"] = optional
    return schema


def _spatial_struct_fields():
    return [
        _jdbc_field("wkb", "bytes"),
        _jdbc_field("srid", "int32", optional=True)
    ]


def _create_table(table_name):
    with psycopg2.connect(**DEFAULT_DB_CONFIG) as connection:
        with connection.cursor() as cursor:
            cursor.execute(f"""
                CREATE TABLE test.{table_name} (
                    record_id text PRIMARY KEY,
                    geometry_value geometry,
                    geography_value geography,
                    point_value geometry(point),
                    zoned_time_value timetz,
                    zoned_timestamp_value timestamptz
                )
            """)


def _drop_table(table_name):
    with psycopg2.connect(**DEFAULT_DB_CONFIG) as connection:
        with connection.cursor() as cursor:
            cursor.execute(f"DROP TABLE IF EXISTS test.{table_name}")


def _connect_record(record_id):
    wkb = base64.b64encode(struct.pack("<BI2d", 1, 1, 2.0, 41.0)).decode("ascii")
    point_struct = {"wkb": wkb, "srid": 4326}
    fields = [
        _jdbc_field("record_id", "string"),
        _jdbc_field(
            "geometry_value",
            "struct",
            "io.confluent.connect.jdbc.data.geometry.Geometry",
            1,
            _spatial_struct_fields()
        ),
        _jdbc_field(
            "geography_value",
            "struct",
            "org.apache.kafka.connect.data.geometry.Geography",
            1,
            _spatial_struct_fields()
        ),
        _jdbc_field(
            "point_value",
            "struct",
            "io.confluent.connect.jdbc.data.geometry.Point",
            1,
            [
                _jdbc_field("x", "double"),
                _jdbc_field("y", "double"),
                _jdbc_field("wkb", "bytes", optional=True),
                _jdbc_field("srid", "int32", optional=True)
            ]
        ),
        _jdbc_field("zoned_time_value", "string", "io.confluent.connect.jdbc.time.ZonedTime", 1),
        _jdbc_field("zoned_timestamp_value", "string", "io.confluent.connect.jdbc.time.ZonedTimestamp", 1)
    ]

    return {
        "schema": {"type": "struct", "fields": fields, "optional": False},
        "payload": {
            "record_id": record_id,
            "geometry_value": point_struct,
            "geography_value": point_struct,
            "point_value": {"x": 2.0, "y": 41.0, **point_struct},
            "zoned_time_value": "12:34:56.123456+02:00",
            "zoned_timestamp_value": "2025-05-15T12:34:56.123456+02:00"
        }
    }


def _read_row(table_name, record_id):
    with psycopg2.connect(**DEFAULT_DB_CONFIG) as connection:
        with connection.cursor() as cursor:
            cursor.execute(
                f"""
                SELECT
                    ST_X(geometry_value), ST_Y(geometry_value),
                    ST_X(geography_value::geometry), ST_Y(geography_value::geometry),
                    ST_X(point_value), ST_Y(point_value),
                    zoned_time_value, zoned_timestamp_value
                FROM test.{table_name}
                WHERE record_id = %s
                """,
                (record_id,)
            )
            return cursor.fetchone()


def _wait_for_row(table_name, record_id, timeout=90):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        row = _read_row(table_name, record_id)
        if row is not None:
            return row
        time.sleep(0.5)
    return None


def test_jdbc_sink_writes_custom_spatial_and_zoned_logical_types(multiservice_stack):
    suffix = uuid.uuid4().hex[:12]
    connector_name = f"jdbc-logical-types-{suffix}"
    topic = f"kafnus-jdbc-logical-types-{suffix}"
    table_name = f"jdbc_logical_types_{suffix}"
    record_id = f"logical-types-{suffix}"
    connect_url = f"http://{multiservice_stack.kafkaConnectHost}:{multiservice_stack.KafkaConnectPort}"
    connector_created = False

    _create_table(table_name)
    try:
        connector_config = {
            "name": connector_name,
            "config": {
                "connector.class": "io.confluent.connect.jdbc.JdbcSinkConnector",
                "tasks.max": "1",
                "topics": topic,
                "connection.url": "jdbc:postgresql://${env:KAFNUS_TESTS_PG_HOST}:${env:KAFNUS_TESTS_PG_PORT}/${env:KAFNUS_TESTS_PG_DBNAME}",
                "connection.user": "${env:KAFNUS_TESTS_PG_USER}",
                "connection.password": "${env:KAFNUS_TESTS_PG_PASSWORD}",
                "db.timezone": "UTC",
                "insert.mode": "insert",
                "pk.mode": "none",
                "table.name.format": f"test.{table_name}",
                "auto.create": "false",
                "auto.evolve": "false",
                "delete.enabled": "false",
                "value.converter": "org.apache.kafka.connect.json.JsonConverter",
                "value.converter.schemas.enable": "true",
                "key.converter": "org.apache.kafka.connect.storage.StringConverter"
            }
        }
        response = requests.post(
            f"{connect_url}/connectors",
            headers={"Content-Type": "application/json"},
            json=connector_config,
            timeout=30
        )
        response.raise_for_status()
        connector_created = True
        wait_for_connector(name=connector_name, url=connect_url)

        producer = Producer({"bootstrap.servers": f"{multiservice_stack.kafkaHost}:{multiservice_stack.kafkaPort}"})
        producer.produce(topic, key=record_id, value=json.dumps(_connect_record(record_id)))
        assert producer.flush(30) == 0, "Kafka producer did not deliver the test record"

        row = _wait_for_row(table_name, record_id)
        if row is None:
            status = requests.get(f"{connect_url}/connectors/{connector_name}/status", timeout=10)
            pytest.fail(f"JDBC sink did not write the record; connector status: {status.text}")

        assert row[:6] == pytest.approx((2.0, 41.0, 2.0, 41.0, 2.0, 41.0))

        expected_time = datetime.time.fromisoformat("12:34:56.123456+02:00")
        expected_time_utc = datetime.datetime.combine(
            datetime.date(2000, 1, 1), expected_time
        ).astimezone(datetime.timezone.utc).time().replace(tzinfo=None)
        actual_time_utc = datetime.datetime.combine(
            datetime.date(2000, 1, 1), row[6]
        ).astimezone(datetime.timezone.utc).time().replace(tzinfo=None)
        assert actual_time_utc == expected_time_utc

        expected_timestamp = datetime.datetime.fromisoformat("2025-05-15T12:34:56.123456+02:00")
        assert row[7].astimezone(datetime.timezone.utc) == expected_timestamp.astimezone(datetime.timezone.utc)
    finally:
        if connector_created:
            response = requests.delete(f"{connect_url}/connectors/{connector_name}", timeout=30)
            if response.status_code not in (200, 204, 404):
                response.raise_for_status()
        _drop_table(table_name)
