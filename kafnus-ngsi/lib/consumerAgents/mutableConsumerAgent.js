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

const { createConsumerAgent } = require('./sharedConsumerAgentFactory');
const { handleEntityCb } = require('../utils/handleEntityCb');
const { recordFlowProcessing } = require('../utils/admin');
const { getFiwareContext } = require('../utils/ngsiUtils');
const { config } = require('../../kafnusConfig');
const logger = require('../utils/logger');
const Kafka = require('@confluentinc/kafka-javascript');

async function startMutableConsumerAgent(log, producer) {
    const topic = config.ngsi.prefix + 'raw_mutable';
    const groupId = 'ngsi-processor-mutable';
    const suffix = '_mutable' + config.ngsi.suffix;

    const consumer = await createConsumerAgent(log, {
        groupId,
        topic,
        producer,
        onData: async (msg) => {
            const start = Date.now();
            let processingResult = 'success';
            const fiwareContext = getFiwareContext(msg.headers, {});
            const service = fiwareContext.service;
            const k = msg.key?.toString() || '';
            const v = msg.value?.toString() || '';
            log.info(`[raw_mutable] Key: ${k}, Value: ${v}`);
            const configContext = {
                op: 'mutableConsumer',
                corr: fiwareContext.correlator,
                service: fiwareContext.service,
                subservice: fiwareContext.servicepath
            };
            const currentlog = logger.createChildLogger(configContext);

            try {
                currentlog.info(`rawValue: '${v}'`);
                await handleEntityCb(
                    currentlog,
                    v,
                    {
                        headers: msg.headers,
                        suffix,
                        flowSuffix: '_mutable',
                        includeTimeinstant: true,
                        requireTimeinstant: true,
                        keyFields: ['entityid'],
                        ensureTimeInstant: config.ngsi.ensureTimeInstant
                    },
                    producer
                );
                consumer.commitMessage(msg);
            } catch (err) {
                processingResult = 'error';
                if (err?.code === Kafka.CODES.ERRORS.ERR__QUEUE_FULL) {
                    // No Log, rethrow to createConsumerAgent pause
                    throw err;
                }
                currentlog.error(`[mutable] Error processing event: ${err?.stack || err}`);
                // Policy decision:
                // - if no retries, then commit here (to avoid infinite loop)
                // consumer.commitMessage(msg);
                // - if yes retries, do not commit and do not rethrow to avoid upper layer handle this as backpressure
            } finally {
                const duration = (Date.now() - start) / 1000;
                recordFlowProcessing('mutable', service, duration, processingResult);
            }
        }
    });

    return consumer;
}

module.exports = startMutableConsumerAgent;
