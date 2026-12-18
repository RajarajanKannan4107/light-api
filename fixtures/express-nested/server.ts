import express from 'express';
import adminRouter from './routes/admin';
import apiRouter from './routes/index';
import legacyRouter from './routes/legacy'; // file does not exist: must stay unresolved
import { verifyToken } from './middleware/auth';

const app = express();
app.use(express.json());

app.use('/api', apiRouter);
app.use('/admin', verifyToken, adminRouter);
app.use('/legacy', legacyRouter);

app.listen(4000);
