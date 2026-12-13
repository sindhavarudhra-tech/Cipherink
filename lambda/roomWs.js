const {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand
} = require("@aws-sdk/client-apigatewaymanagementapi");
const {
  PutCommand,
  DeleteCommand,
  QueryCommand
} = require("@aws-sdk/lib-dynamodb");
const {
  ddb,
  TABLE_NAME,
  getRoom,
  processRoomAction,
  sanitizeRoomForPlayer
} = require("../api/room");

const CONN_TTL_SECONDS = 60 * 60 * 6;

function getManagementClient(event) {
  const domain = event.requestContext?.domainName;
  const stage = event.requestContext?.stage;
  const endpoint =
    process.env.ROOM_WS_ENDPOINT ||
    (domain && stage ? `https://${domain}/${stage}` : undefined);
  return new ApiGatewayManagementApiClient(
    endpoint ? { endpoint } : {}
  );
}

async function saveConnection(connectionId, roomCode, sessionId) {
  if (!connectionId || !roomCode) return;
  await ddb.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        pk: `CONN#${connectionId}`,
        sk: "META",
        connectionId,
        roomCode: roomCode.trim().toUpperCase(),
        sessionId: sessionId || null,
        socketType: "room",
        ttl: Math.floor(Date.now() / 1000) + CONN_TTL_SECONDS
      }
    })
  );
}

async function deleteConnection(connectionId) {
  if (!connectionId) return;
  await ddb.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: { pk: `CONN#${connectionId}`, sk: "META" }
    })
  );
}

async function getRoomConnections(roomCode) {
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: "roomCode-index",
      KeyConditionExpression: "roomCode = :code",
      ExpressionAttributeValues: { ":code": roomCode.trim().toUpperCase() }
    })
  );
  return (res.Items || []).filter((item) => item.socketType === "room");
}

async function broadcastRoomState(event, room) {
  if (!room || !room.code) return;
  const client = getManagementClient(event);
  const conns = await getRoomConnections(room.code);

  await Promise.all(
    conns.map(async (conn) => {
      const state = sanitizeRoomForPlayer(room, conn.sessionId);
      try {
        await client.send(
          new PostToConnectionCommand({
            ConnectionId: conn.connectionId,
            Data: Buffer.from(JSON.stringify({ type: "room_state", state }))
          })
        );
      } catch (err) {
        if (err.statusCode === 410 || err.$metadata?.httpStatusCode === 410) {
          await deleteConnection(conn.connectionId);
        } else {
          console.error("Room WS post error:", err);
        }
      }
    })
  );
}

exports.handler = async (event) => {
  const routeKey = event.requestContext?.routeKey;
  const connectionId = event.requestContext?.connectionId;

  if (routeKey === "$connect") {
    return { statusCode: 200, body: "Connected" };
  }

  if (routeKey === "$disconnect") {
    await deleteConnection(connectionId);
    return { statusCode: 200, body: "Disconnected" };
  }

  let body = {};
  try {
    body = event.body ? JSON.parse(event.body) : {};
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: "Invalid JSON" }) };
  }

  const action = body.action || routeKey;
  const result = await processRoomAction({ ...body, action });

  const targetCode = result.code || result.room?.code || body.code;
  if (targetCode) {
    await saveConnection(
      connectionId,
      targetCode,
      result.sessionId || body.sessionId
    );
  }

  const client = getManagementClient(event);
  const { room, ...callerPayload } = result;

  if (connectionId) {
    try {
      await client.send(
        new PostToConnectionCommand({
          ConnectionId: connectionId,
          Data: Buffer.from(JSON.stringify({ type: "action_result", ...callerPayload }))
        })
      );
    } catch (err) {
      if (err.statusCode === 410 || err.$metadata?.httpStatusCode === 410) {
        await deleteConnection(connectionId);
      }
    }
  }

  const latestRoom = room || (targetCode ? await getRoom(targetCode) : null);
  if (latestRoom && action !== "sync") {
    await broadcastRoomState(event, latestRoom);
  }

  return { statusCode: 200, body: "OK" };
};