import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { strToU8, zipSync } from 'fflate';
import { schoolFixture } from './school-http-fixture.mjs';
import { referenceProgram, referenceWires } from '../src/plc/exercises.ts';
import { gradeJob } from '../school/grader/official.ts';
import { createR5Project } from '../src/plc/profiles/course-r5.ts';
import { emptyPacking } from '../src/plc/packingWorksheet.ts';

test(
  'PLC assignment, immutable language, server grading, Word receipt and teacher reopening in PHP and SQL',
  { timeout: 240000 },
  async (t) => {
    const f = await schoolFixture(t),
      teacher = await f.make('plc.teacher', 'teacher'),
      student = await f.make('plc.student');
    const ok = async (p, status = 200) => {
      const response = await p;
      assert.equal(response.status, status, response.text);
      return response.json;
    };
    const c = (
      await ok(teacher.client.call('create-class', { name: 'PLC test', schoolYear: '2026/2027' }), 201)
    ).class;
    const csv = 'username;displayName\n' + student.user.username + ';' + student.user.displayName;
    const plan = await ok(teacher.client.call('preview-students', { classId: c.id, csv }));
    await ok(
      teacher.client.call('import-students', {
        classId: c.id,
        csv,
        previewToken: plan.previewToken,
        linkExisting: true,
      }),
    );
    const task = (await ok(teacher.client.call('publish-task', { taskKey: 'plc-r4/PLC02' }), 201)).task;
    const word = {
      name: 'E06.docx',
      base64: Buffer.from(
        zipSync({
          '[Content_Types].xml': strToU8(
            '<Types><Override ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
          ),
          'word/document.xml': strToU8(
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>',
          ),
        }),
      ).toString('base64'),
    };
    const priorR4=[];
    for (const target of ['plc-lad', 'plc-fbd', 'plc-choice']) {
      const a = (
        await ok(
          teacher.client.call('create-assignment', { classId: c.id, taskVersionId: task.id, target }),
          201,
        )
      ).assignment;
      const w = await ok(student.client.call('begin-attempt', { assignmentId: a.id }));
      const project = w.snapshot.project,
        attemptId = w.attempt.id;
      project.program = referenceProgram('PLC02');
      project.wires = referenceWires('PLC02');
      project.prediction = { output: '1', lamp: '0', terminal: 'H1-' };
      project.language = target === 'plc-lad' ? 'LAD' : 'FBD';
      const body = { attemptId, expectedRevision: 1, requestKey: randomUUID(), project };
      if (target !== 'plc-choice')
        await ok(
          student.client.call('save-work', {
            ...body,
            project: { ...project, language: project.language === 'LAD' ? 'FBD' : 'LAD' },
          }),
          422,
        );
      const r = (await ok(student.client.call('save-work', body))).saved;
      assert.equal(r.revision, 2);
      assert.equal((await ok(student.client.call('save-work', body))).saved.revision, 2);
      const lock = { attemptId, expectedRevision: 2, requestKey: randomUUID(), word };
      const closed = await ok(student.client.call('finish-attempt', lock));
      assert.equal(closed.attempt.status, 'locked');
      assert.equal(closed.submission.word.name, 'E06.docx');
      assert.equal((await ok(student.client.call('finish-attempt', lock))).submission.id, closed.submission.id);
      assert.equal(
        (await ok(teacher.client.call('attempt&id=' + attemptId))).snapshot.project.language,
        project.language,
      );
      const privateCall = (action, data) => {
        const r = f.gradingCommand(action, data);
        assert.equal(r.status, 0, r.stderr);
        return JSON.parse(r.stdout);
      };
      let found = false;
      for (let i = 0; i < 8; i++) {
        const result = privateCall('claim');
        if (!result.job) break;
        const job = result.job,
          report = await gradeJob(job, { root: process.cwd() });
        privateCall('complete', { jobId: job.jobId, lease: job.lease, report });
        if (job.attemptId === attemptId && job.revision === 2) {
          assert.equal(report.points, 10);
          found = true;
          break;
        }
      }
      assert.ok(found);
      const seen = await ok(teacher.client.call('attempt&id=' + attemptId));
      assert.equal(seen.snapshot.grading.points, 10);
      priorR4.push({attemptId,revision:seen.snapshot.revision,hash:seen.snapshot.contentHash,submission:seen.submission.id,points:seen.snapshot.grading.points});
      const next = await ok(
        teacher.client.call('reopen-attempt', {
          attemptId,
          submissionId: closed.submission.id,
          reason: 'Dodaj usporedbu dvaju tragova.',
          requestKey: randomUUID(),
        }),
      );
      assert.notEqual(next.attempt.id, attemptId);
      assert.equal(next.attempt.status, 'in_progress');
      assert.equal(next.snapshot.project.language, project.language);
      assert.equal(
        (await ok(student.client.call('begin-attempt', { assignmentId: a.id }))).attempt.id,
        next.attempt.id,
      );
    }

    // The existing R4 PLC10 packing worksheet is an optional additional record,
    // not a reason to reject a previously supported project.
    const r4Packing=(await ok(teacher.client.call('publish-task',{taskKey:'plc-r4/PLC10'}),201)).task;
    const pa=(await ok(teacher.client.call('create-assignment',{classId:c.id,taskVersionId:r4Packing.id,target:'plc-lad'}),201)).assignment;
    const pw=await ok(student.client.call('begin-attempt',{assignmentId:pa.id}));
    const pp={...pw.snapshot.project,packing:{...emptyPacking(),runs:{A:true,B:true}}};
    assert.equal((await ok(student.client.call('save-work',{attemptId:pw.attempt.id,expectedRevision:1,requestKey:randomUUID(),project:pp}))).saved.revision,2);
    assert.deepEqual((await ok(teacher.client.call('attempt&id='+pw.attempt.id))).snapshot.project.packing,pp.packing);

    const catalog=(await ok(teacher.client.call('catalog'))).catalog;
    assert.equal(catalog.entries.filter(e=>e.set==='plc-r4').length,10);
    assert(catalog.entries.every(e=>e.set!=='plc-r5'));
    assert(catalog.gradingProfiles.every(p=>!p.taskKey.startsWith('plc-r5/')));
    await ok(teacher.client.call('publish-task',{taskKey:'plc-r5/PLC01'}),422);

    // Reproduce records from a pre-upgrade dataset without enabling R5 in the
    // new catalog. No schema migration or mutation is needed to read the old work.
    const key='plc-r5/PLC01';
    const profile=JSON.parse(readFileSync('school/grader/profiles.json','utf8')).profiles.find(p=>p.taskKey===key);
    const rubric={format:'labosv2-rubric',version:1,authority:'server-verified',checkerVersion:profile.checkerVersion,
      profileId:profile.id,targets:profile.targets,instructions:profile.instructions,title:profile.title,criteria:profile.criteria,
      maxPoints:profile.criteria.reduce((n,x)=>n+x.maxPoints,0),taskKey:key,contract:profile.contract};
    const initial={...createR5Project('PLC01','LAD'),id:'historical-plc-r5',target:'plc-lad'};
    const definition={...task.definition,set:'plc-r5',key,lessonId:'PLC01',code:'PLC01',variantId:'PLC01'};
    const hash=createHash('sha256').update(JSON.stringify(initial)).digest('hex');
    f.sql('INSERT INTO school_tasks (task_key,last_version) VALUES (?,1)',[key]);
    const taskId=Number(f.sql('SELECT id FROM school_tasks WHERE task_key=?',[key])[0].id);
    f.sql('INSERT INTO task_versions (task_id,version,definition,rubric,starters,content_hash,published_by) VALUES (?,1,?,?,?,?,?)',
      [taskId,JSON.stringify(definition),JSON.stringify(rubric),JSON.stringify({'plc-lad':initial}),hash,teacher.user.id]);
    const versionId=Number(f.sql('SELECT id FROM task_versions WHERE task_id=?',[taskId])[0].id);
    await ok(teacher.client.call('create-assignment',{classId:c.id,taskVersionId:versionId,target:'plc-lad'}),422);
    f.sql('INSERT INTO class_assignments (class_id,task_version_id,target,created_by) VALUES (?,?,?,?)',[c.id,versionId,'plc-lad',teacher.user.id]);
    const assignmentId=Number(f.sql('SELECT id FROM class_assignments WHERE task_version_id=?',[versionId])[0].id);
    await ok(student.client.call('begin-attempt',{assignmentId}),422);
    assert.equal(f.sql('SELECT COUNT(*) AS n FROM school_attempts WHERE assignment_id=?',[assignmentId])[0].n,0);
    f.sql('INSERT INTO school_attempts (assignment_id,student_id,current_revision) VALUES (?,?,1)',[assignmentId,student.user.id]);
    const attemptId=Number(f.sql('SELECT id FROM school_attempts WHERE assignment_id=?',[assignmentId])[0].id);
    f.sql('INSERT INTO work_snapshots (attempt_id,revision,base_revision,request_key,project,content_hash) VALUES (?,1,0,?,?,?)',
      [attemptId,'initial-snapshot',JSON.stringify(initial),hash]);
    const attempted=await ok(student.client.call('begin-attempt',{assignmentId}));
    assert.equal(attempted.attempt.id,attemptId);
    assert.equal(attempted.snapshot.contentHash,hash);
    assert.deepEqual(attempted.snapshot.project,initial);
    await ok(student.client.call('save-work',{attemptId,expectedRevision:1,requestKey:randomUUID(),project:initial}),422);
    await ok(student.client.call('finish-attempt',{attemptId,expectedRevision:1,requestKey:randomUUID(),needsEvidence:true}),422);
    f.sql("UPDATE school_attempts SET status='locked' WHERE id=?",[attemptId]);
    f.sql('INSERT INTO school_submissions (attempt_id,revision,request_key,snapshot_hash,task_version_id,rubric_hash) VALUES (?,1,?,?,?,?)',
      [attemptId,randomUUID(),hash,versionId,hash]);
    const archived=await ok(teacher.client.call('attempt&id='+attemptId));
    assert.equal(archived.attempt.status,'locked');
    assert.equal(archived.snapshot.contentHash,hash);
    assert.deepEqual(archived.snapshot.project,initial);
    assert.equal(archived.assignment.task.rubric.profileId,profile.id);
    await ok(teacher.client.call('reopen-attempt',{attemptId,submissionId:archived.submission.id,
      requestKey:randomUUID(),reason:'Test arhive'}),422);
    assert.equal(f.sql('SELECT COUNT(*) AS n FROM school_attempts WHERE assignment_id=?',[assignmentId])[0].n,1);
    for(const prior of priorR4){
      const saved=await ok(teacher.client.call('attempt&id='+prior.attemptId));
      assert.equal(saved.snapshot.revision,prior.revision);assert.equal(saved.snapshot.contentHash,prior.hash);
      assert.equal(saved.submission.id,prior.submission);assert.equal(saved.snapshot.grading.points,prior.points);
      assert.equal(saved.snapshot.project.model,'PLC-700-R4');assert.equal(saved.snapshot.project.rubric,1);
    }
  },
);
