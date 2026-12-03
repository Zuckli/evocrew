import type { FastifyInstance } from 'fastify';
export async function closeHttp(app:FastifyInstance,deadlineMs=5000):Promise<void>{
 const timer=setTimeout(()=>{app.server.closeAllConnections();},deadlineMs);timer.unref();
 try{await app.close();}finally{clearTimeout(timer);}
}
