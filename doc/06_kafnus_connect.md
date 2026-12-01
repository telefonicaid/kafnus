# 🔄 Kafnus Connect Overview

Kafnus Connect is the component responsible for persisting the NGSI notifications processed by **Kafnus NGSI** into external data sinks such as **PostGIS**, **MongoDB**, or **HTTP endpoints**.  
It is built upon **Kafka Connect**, and forms part of the modular Kafnus architecture designed to replace **Cygnus** with a more scalable, flexible, and cloud-native ecosystem.

---

## ⚙️ Role in the Kafnus Ecosystem

Within the Kafnus architecture:

1. **Kafnus NGSI** receives notifications from the **Orion Context Broker** and publishes normalized NGSI records into Kafka topics with **NGSI-standard headers**.  
2. **Kafnus Connect** consumes those topics and:
   - Applies **Single Message Transforms (SMTs)** to interpret headers and determine routing
   - Routes the data to persistent sinks (databases or external APIs) using configurable sink connectors
3. Each sink connector can apply additional transformations before writing to its destination.

This modular design allows flexible data routing and storage without modifying the upstream NGSI service.

---

## 🧩 Supported Sink Types

Kafnus Connect currently supports the following sinks:

- **PostGIS (JDBC Sink)** – stores structured entity data into PostgreSQL/PostGIS tables  
- **MongoDB Sink** – persists JSON-based documents  
- **HTTP Sink** – forwards data to REST APIs or external endpoints  

Custom **Single Message Transforms (SMTs)** are available to dynamically route records based on message metadata. The most important is the **HeaderRouter** SMT.

---

## 🧠 HeaderRouter SMT – Dynamic SQL Routing

### Purpose

The **HeaderRouter** SMT (introduced in [PR #13 of kafnus-connect](https://github.com/telefonicaid/kafnus-connect/pull/13)) moves **all SQL routing logic** from NGSI into Kafka Connect.

**Key principle:** NGSI emits only standard NGSI headers and metadata. HeaderRouter uses these headers to determine the final schema and table names according to a **configurable datamodel**.

The effective datamodel can be overridden per record using the `fiware-datamodel` Kafka header.

Resolution order:
1. If `fiware-datamodel` header exists and is not empty → it overrides the configured datamodel
2. Otherwise → the connector-level `transforms.HeaderRouter.datamodel` is used
3. If neither is defined → `dm-by-entity-type-database` is applied as default

### Minimal Configuration

```properties
transforms=HeaderRouter
transforms.HeaderRouter.type=com.telefonica.HeaderRouter
transforms.HeaderRouter.datamodel=dm-by-entity-type-database
```

**How it works:**

1. Reads NGSI-standard headers from the message
2. Constructs `schema.table` based on the datamodel
3. **Overwrites the Kafka topic** with `schema.table`
4. The JDBC Sink uses standard `table.name.format: ${topic}` to write to the correct table

This approach:
- ✅ Preserves NGSI abstraction (no SQL concerns in NGSI)
- ✅ Supports multiple datamodels without code changes
- ✅ Enables multi-tenant and multi-schema deployments
- ✅ Uses standard JDBC Sink configuration

### Supported Datamodels

#### 1. `dm-by-entity-type-database` (Primary)

Most commonly used. Each entity type gets its own table per service.

| Element | Resolved Value |
|---------|---|
| **Schema** | `fiware-service` header value |
| **Table** | `<fiware-servicepath>_<entityType>` |

**Example:**

```
Headers:
  fiware-service: mycompany
  fiware-servicepath: /sensors
  entityType: TemperatureSensor

Resulting topic: mycompany.sensors_temperaturesensor
```

#### 2. `dm-by-entity-type-database-schema`

| Element | Resolved Value |
|---------|---|
| **Schema** | `fiware-servicepath` header value |
| **Table** | `<fiware-servicepath>_<entityType>` |

This model isolates data by service path at schema level instead of service level.

```
Headers:
  fiware-service: mycompany
  fiware-servicepath: /sensors
  entityType: TemperatureSensor

Resulting topic: sensors.sensors_temperaturesensor
```

#### 3. `dm-by-fixed-entity-type-database-schema`

Used for pre-created schema structures where entity type is the table name.

| Element | Resolved Value |
|---------|---|
| **Schema** | `fiware-servicepath` header value |
| **Table** | `<entityType>` |

**Example:**

```
Headers:
  fiware-service: mycompany
  fiware-servicepath: /sensors
  entityType: TemperatureSensor

Resulting topic: sensors.temperaturesensor
```

#### 4. `dm-postgis-errors` (Error DLQ Handling)

Special datamodel for error logs from failed JDBC operations.

| Element | Resolved Value |
|---------|---|
| **Schema** | `fiware-service` header value |
| **Table** | `<fiware-service>_error_log` |

**Example:**

```
Headers:
  fiware-service: mycompany

Resulting topic: mycompany.mycompany_error_log
```

### Flexible Header Resolution

Each field in the HeaderRouter supports flexible resolution:

#### Supported Field Names

- `service` (maps to `fiware-service` header)
- `servicepath` (maps to `fiware-servicepath` header)
- `datamodel` (maps to `fiware-datamodel` header if present)
- `entitytype` (maps to `entityType` header)
- `entityid` (maps to `entityId` header)
- `suffix` (maps to `suffix` header, or static value)
- `schema` (optional override of the final schema)

#### Resolution Algorithm

For each field in the configuration:

1. **If no configuration is provided** → use the default header name
2. **If configuration exists:**
   - If a message header with that name exists → use the header value
   - If no header → treat as a **static literal value**

**Examples:**

```json
{
  "transforms.HeaderRouter.headers.service": "tenant1"
}
```

If header `tenant1` does not exist in the message, the literal string `"tenant1"` becomes the schema name. This enables:
- Single-tenant deployments (fixed schema)
- Multi-tenant deployments (dynamic schema from headers)
- Test environments with overridden schemas

### Table Suffix Support

The HeaderRouter can append a **static or dynamic suffix** to table names:

```properties
# Static suffix
transforms.HeaderRouter.suffix=_historic

# Dynamic suffix from header
# (if 'suffix' header is present in the message)
```

**Behavior:**
- If suffix is configured but header is absent → empty string is used (never `null`)
- Common use cases:
  - `_historic` – for historical data tables
  - `_lastdata` – for last known value tables
  - `_mutable` – for mutable/editable data

### Schema Override (Support for Issue #177)

The HeaderRouter supports **explicit schema override**, resolving the limitation of the JDBC Sink fixed schema behavior.

#### Configuration

```json
{
  "transforms.HeaderRouter.headers.schema": "test_schema"
}
```

#### Behavior

- If configured → **always uses the specified schema**, regardless of datamodel
- If not configured → uses the schema determined by the datamodel

**Example:**

```
datamodel: dm-by-entity-type-database
headers.schema: test_schema

Result: test_schema.servicepath_entityType
```

This directly addresses **Issue #177 – Study support for variable schema in JDBC connectors**, allowing tests and variable deployments to override the schema without changing connector configuration.

### Robustness & Error Handling

- Each datamodel validates its required fields
- Missing mandatory metadata → `ConfigException` at startup
- The SMT does **not implement retries** (delegated to Kafka Connect)
- Failed record routing → sent to connector DLQ for later inspection

#### JDBC Sink Record Errors and Batches

For the historic PostGIS sink, `errors.tolerance=all` and the configured
`errors.deadletterqueue.topic.name` route tolerated record failures to the
Connect DLQ (`smc_raw_errors` in the E2E configuration). Kafnus NGSI consumes
that topic and writes a structured row to the corresponding `<db>_error_log`
topic. `max.retries=0` means the JDBC sink does not retry a failed record;
`connection.attempts` and `connection.backoff.ms` control connection setup, not
record retries.

`batch.size` groups records for JDBC writes, but DLQ handling alone does not
guarantee that every JDBC driver or failure rolls back an entire batch. In the
tested three-record case (`batch.size=3`), the duplicate-key record is logged
while the valid rows before and after it persist. See
`tests_end2end/batching/test_jdbc_batch_errors.py` for that specific behavior.

#### JDBC sink failures that are not sent to the DLQ

`errors.tolerance=all` covers converters and SMTs, plus the errors the JDBC sink itself reports: SQL errors, and missing
tables or columns. Any other exception raised by the sink fails the task, which stops consuming its topic until it is
fixed. This includes a record that lacks one of the configured `pk.fields`, in connector versions that do not report it.

Restarting the task, or downgrading kafnus-ngsi, does not help, because the record is still the next one to be read.
Fix the connector configuration and the pending records are processed, as long as the topic retention has not expired.

---

## HTTP Sink: Retry and DLQ Semantics

The following points describe the current behavior observed in Kafnus deployments and tests:

1. **`max.retries` controls retry attempts in the HTTP connector**
  - `max.retries=0` means no retry attempts.
  - `max.retries>0` enables retry attempts according to the connector implementation and backoff settings.

2. **Not every HTTP 200 with GraphQL `errors` is treated as retryable/DLQ**
  - In the current implementation of the HTTP connector used by Kafnus, some responses can be handled without raising `IOException`.
  - When no `IOException` is raised, Kafka Connect does not apply retry/DLQ handling for that record.

3. **Current agreed behavior for `already exists` responses**
  - For GraphQL responses equivalent to `already exists` / `already created`, the current behavior is accepted as non-retry and non-DLQ.
  - This avoids noisy error logs for idempotent create operations.

4. **Other business errors should still be captured**
  - Errors such as missing referenced relations are expected to remain visible and auditable.
  - These cases are validated through functional tests and error-log checks.

---

## 🌱 MongoNamespacePrefix SMT – Dynamic MongoDB Namespace Routing

### Purpose

The **MongoNamespacePrefix** SMT handles a limitation of the MongoDB Kafka Sink connector: it does **not support string composition** (e.g., `prefix + field`) via configuration.

Namespace mapping can only use field values as-is, so any logic for **prefixing database or collection names must be handled before the record reaches the MongoDB Sink**.

**Key principle:** Similar to `HeaderRouter`, this SMT moves **all MongoDB namespace routing logic** into Kafka Connect, keeping upstream components (Kafnus NGSI) agnostic of persistence details.

### How It Works

1. **Reads** the MongoDB database and collection names from Kafka record headers
2. **Prepends** a configurable prefix to each
3. **Writes** the resulting values back to the same headers
4. **Leaves** the Kafka topic unchanged

The MongoDB Sink connector then uses standard `FieldPathNamespaceMapper` configuration:

```properties
transforms=MongoPrefix
transforms.MongoPrefix.type=com.telefonica.MongoNamespacePrefix
transforms.MongoPrefix.dbname.prefix=bigdata_db_
transforms.MongoPrefix.collection.prefix=bigdata_col_

# Sink configuration (unchanged)
namespace.mapper=FieldPathNamespaceMapper
namespace.mapper.key.database.field=database
namespace.mapper.key.collection.field=collection
```

### Configuration Parameters

| Parameter | Example | Description |
|-----------|---------|-------------|
| `dbname.prefix` | `bigdata_db_` | Prefix to prepend to database names from headers |
| `collection.prefix` | `bigdata_col_` | Prefix to prepend to collection names from headers |

### Example

**Before SMT:**

```
Headers:
  database: myservice
  collection: sensor_data

Message reaches MongoDB Sink with:
  db: myservice
  col: sensor_data
```

**After MongoNamespacePrefix SMT:**

```
Headers:
  database: bigdata_myservice
  collection: bigdata_sensor_data

Message reaches MongoDB Sink with:
  db: bigdata_myservice
  col: bigdata_sensor_data
```

### Relationship with HeaderRouter

Both SMTs follow the **same architectural principle**:

| Aspect | HeaderRouter (JDBC) | MongoNamespacePrefix (MongoDB) |
|--------|-------|--------|
| **Connector limitation** | JDBC needs fixed topic → table mapping | MongoDB Sink cannot compose namespace strings |
| **Where logic lives** | Kafka Connect SMT | Kafka Connect SMT |
| **Input** | NGSI headers (service, servicepath, entityType) | MongoDB namespace headers (database, collection) |
| **Output** | Physical SQL destination (topic) | Physical MongoDB namespace (headers) |
| **Upstream awareness** | Not required | Not required |

This keeps **all physical persistence logic inside Kafka Connect**, ensuring consistent architecture across JDBC and MongoDB sinks.

---

## 🧱 Deployment and Configuration

Kafnus Connect runs as a standalone **Kafka Connect distributed worker**.  
Its configuration is generated dynamically via the `docker-entrypoint.sh` script based on environment variables defined in the Docker Compose setup.

Connectors are registered automatically or via REST API calls (`POST /connectors`), with their definitions stored as JSON files in the `sinks/` directory.

For example:

```bash
curl -X POST http://localhost:8083/connectors \
  -H "Content-Type: application/json" \
  --data @pg-sink-historic.json
```

The environment and plugin structure are fully described in the [kafnus-connect repository](https://github.com/telefonicaid/kafnus-connect)

## 🧪 Testing and Integration

In the Kafnus-NGSI repository, tests include the **Kafnus Connect** service within the multi-service Docker Compose environment.
This enables end-to-end verification — from NGSI ingestion to final data persistence in PostGIS or MongoDB.

Example topics for testing:
- `smc_test_historic_processed`
- `smc_test_lastdata_processed`
- `smc_test_mongo_processed`
- `smc_test_http_processed`

The configuration ensures reproducible and isolated testing environments for all connectors.

---

## 🧭 Navigation

- [⬅️ Previous: Kafnus NGSI](/doc/05_kafnus_ngsi.md)
- [🏠 Main index](/README.md#documentation)
- [➡️ Next: Monitoring](/doc/07_monitoring.md)
