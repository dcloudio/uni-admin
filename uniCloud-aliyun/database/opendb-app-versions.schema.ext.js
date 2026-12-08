'use strict';

const collection = 'opendb-app-versions';
const mode = ['type', 'is_vapor'];
const identity = ['appid', 'platform', ...mode, 'version', 'url', 'file_id', 'file_domain', 'sha256'];
const serverFields = ['isVapor', 'wgt_diff', 'wgt_published_at', 'wgt_draft_updated_at', 'wgt_release'];

function isReleaseId(id) {
  return typeof id === 'string' && id.startsWith('wgt-release-');
}

function isVapor(record) {
  return record.type === 'wgt' && (record.is_vapor === true || record.isVapor === true);
}

function touches(fields, path) {
  return fields.some((field) => path === field || path.startsWith(field + '.'));
}

function protectedRecords(db, where) {
  const command = db.command;
  return db.collection(collection).where(command.and([
    where || {},
    command.or([{ wgt_release: command.exists(true) }, { wgt_published_at: command.exists(true) }, command.and([
      { type: 'wgt' }, command.or([{ is_vapor: true }, { isVapor: true }]),
    ])]),
  ]));
}

module.exports = {
  trigger: {
    beforeRead({ docId }) {
      if (isReleaseId(docId)) throw new Error('蒸汽 WGT 发布记录仅可由云函数访问');
    },

    afterRead({ result }) {
      if (Array.isArray(result.data)) {
        result.data = result.data.filter((record) => !isReleaseId(record._id) && !record.wgt_release);
      }
    },

    beforeCreate({ addDataList }) {
      for (const record of addDataList) {
        if (isReleaseId(record._id) || Object.keys(record).some((path) => touches(serverFields, path))) {
          throw new Error('蒸汽 WGT 发布字段仅可由云函数写入');
        }
        if (isVapor(record) && record.stable_publish === true) throw new Error('蒸汽 WGT 必须先保存为草稿');
      }
    },

    async beforeUpdate({ where, docId, updateData }) {
      const paths = Object.keys(updateData);
      if (isReleaseId(docId) || paths.some((path) => touches(serverFields, path))) {
        throw new Error('蒸汽 WGT 发布字段仅可由云函数写入');
      }
      for (const path of paths) {
        if (!touches(mode, path)) continue;
        if (path === 'type' ? !['wgt', 'native_app'].includes(updateData[path])
          : !mode.includes(path) || typeof updateData[path] !== 'boolean') throw new Error('版本类型无效');
      }
      const changesStatus = paths.some((path) => touches(['stable_publish'], path));
      const changesIdentity = paths.some((path) => touches(identity, path));
      if (!changesStatus && !changesIdentity) {
        if (!docId) {
          const db = uniCloud.database();
          const { data } = await db.collection(collection).where(db.command.and([
            where || {}, { wgt_release: db.command.exists(true) },
          ])).limit(1).get();
          if (data.length) throw new Error('蒸汽 WGT 发布记录仅可由云函数修改');
        }
        return;
      }

      const db = uniCloud.database();
      if (!docId) {
        throw new Error('请按记录编辑版本包身份或上线状态');
      }

      const { data: [record] } = await db.collection(collection).doc(docId).get();
      if (!record) return;
      if (isVapor({ ...record, ...updateData }) !== isVapor(record)) throw new Error('不可变更版本的蒸汽类型，请新建草稿');
      if (!isVapor(record) && !record.wgt_published_at) return;

      if (changesStatus) {
        if (updateData.stable_publish !== false || record.stable_publish === true) {
          throw new Error('请通过蒸汽 WGT 管理入口上线或下线');
        }
        delete updateData.stable_publish;
      }
      if (record.wgt_published_at || record.stable_publish === true) {
        for (const path of paths) {
          if (!touches(identity, path)) continue;
          if (!identity.includes(path) || JSON.stringify(record[path]) !== JSON.stringify(updateData[path])) {
            throw new Error('已发布蒸汽 WGT 的包身份不可修改');
          }
          delete updateData[path];
        }
      } else if (changesIdentity) {
        // 包身份及废弃引用必须在同一次条件更新内落库，避免并发上线后被草稿写入覆盖。
        const updatedAt = Date.now();
        const command = db.command;
        const { updated } = await db.collection(collection).where(command.and([
          where || {},
          { _id: docId, stable_publish: command.neq(true), wgt_published_at: command.exists(false) },
        ])).update({ ...updateData, wgt_draft_updated_at: updatedAt });
        if (!updated) throw new Error('草稿状态已变化，请刷新后重试');
        // 后续 JQL 写入仅更新时间，避免再次写入包身份。
        for (const path of Object.keys(updateData)) delete updateData[path];
        updateData.wgt_draft_updated_at = Math.max(Date.now(), updatedAt + 1);
      }
    },

    async beforeDelete({ where }) {
      const { data } = await protectedRecords(uniCloud.database(), where).limit(1).get();
      if (data.length) throw new Error('请通过蒸汽 WGT 管理入口删除版本');
    },
  },
};
