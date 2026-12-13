const {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand
} = require("@aws-sdk/client-apigatewaymanagementapi");
const {
  PutCommand,
  DeleteCommand,
  QueryCommand
} = require("@aws-sdk/lib-dynamodb");
const { ddb, TABLE_NAME, getRoom, saveRoom } = require("../api/room");

const CONN_TTL_SECONDS = 60 * 60 * 6;

function getManagementClient(event) {
  const domain = event.requestContext?.domainName;
  const stage = event.requestContext?.stage;
  const endpoint =
    process.env.CANVAS_WS_ENDPOINT ||
    (domain && stage ? `https://${domain}/${stage}` : undefined);
  return new ApiGatewayManagementApiClient(
    endpoint ? { endpoint } : {}
  );
}

async function saveCanvasConnection(connectionId, roomCode, sessionId) {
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
        socketType: "canvas",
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

async function getCanvasRoomConnections(roomCode) {
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: "roomCode-index",
      KeyConditionExpression: "roomCode = :code",
      ExpressionAttributeValues: { ":code": roomCode.trim().toUpperCase() }
    })
  );
  return (res.Items || []).filter((item) => item.socketType === "canvas");
}

async function broadcastToRoomCanvas(event, roomCode, payload, excludeConnectionId) {
  const client = getManagementClient(event);
  const conns = await getCanvasRoomConnections(roomCode);

  await Promise.all(
    conns.map(async (conn) => {
      if (conn.connectionId === excludeConnectionId) return;
      try {
        await client.send(
          new PostToConnectionCommand({
            ConnectionId: conn.connectionId,
            Data: Buffer.from(JSON.stringify(payload))
          })
        );
      } catch (err) {
        if (err.statusCode === 410 || err.$metadata?.httpStatusCode === 410) {
          await deleteConnection(conn.connectionId);
        } else {
          console.error("Canvas WS post error:", err);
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
  const code = (body.code || "").trim().toUpperCase();
  const sessionId = body.sessionId;

  if (action === "register_canvas" && code) {
    await saveCanvasConnection(connectionId, code, sessionId);
    return { statusCode: 200, body: "Registered" };
  }

  if (!code) {
    return { statusCode: 200, body: "Missing room code" };
  }

  await saveCanvasConnection(connectionId, code, sessionId);
  const room = await getRoom(code);
  if (!room) {
    return { statusCode: 200, body: "Room not found" };
  }

  const player = room.players.find((p) => p.id === sessionId);
  const isActiveSpymaster =
    player &&
    player.role === "spymaster" &&
    player.team === room.turnTeam &&
    room.phase === "drawing";

  if (!isActiveSpymaster) {
    return { statusCode: 200, body: "Not active spymaster" };
  }

  if (action === "draw_stroke" && body.stroke) {
    room.currentStrokes = Array.isArray(room.currentStrokes)
      ? [...room.currentStrokes, body.stroke]
      : [body.stroke];
    await saveRoom(room);
    await broadcastToRoomCanvas(
      event,
      code,
      { type: "stroke_added", stroke: body.stroke },
      connectionId
    );
  } else if (action === "clear_canvas") {
    room.currentStrokes = [];
    await saveRoom(room);
    await broadcastToRoomCanvas(
      event,
      code,
      { type: "canvas_cleared" },
      connectionId
    );
  }

  return { statusCode: 200, body: "OK" };
};